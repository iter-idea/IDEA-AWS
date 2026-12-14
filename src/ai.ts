import { execFile } from 'node:child_process';
import { access, constants, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as BedrockRuntime from '@aws-sdk/client-bedrock-runtime';
import * as AWSSQS from '@aws-sdk/client-sqs';
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { AIJob, AIJobStatus, AIOutcome, AITrace, AIUsage, nowISOString } from 'idea-toolbox';

import { DynamoDB } from './dynamoDB';
import { S3 } from './s3';
import { SystemsManager } from './ssm';
import { LambdaLogger } from './lambdaLogger';

const execFileAsync = promisify(execFile);

/**
 * The aliases a project's code names a model by. The project's catalog maps each to a model (the function's `models`),
 * so that a model change is a change of the project, made after its evals: never of a library's update.
 */
export type AIAlias = 'fast' | 'balanced' | 'deep';

interface ModelPrices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * The models that price a long prompt higher: over these prompt tokens, the whole call costs this many times more.
   */
  longPrompt?: { overTokens: number; multiplier: number };
}
/**
 * The list prices of the models, in USD per million tokens, by the model's id (without the profile's prefix): for the
 * estimated cost, which feeds the metrics and the budgets, not for the invoice. The cross-region profiles cost 10% more
 * than the global ones. A model enters a project's catalog with the Organization's policy; here, with its prices.
 */
const LIST_PRICES_USD_PER_MILLION_TOKENS: Record<string, ModelPrices> = {
  'anthropic.claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    longPrompt: { overTokens: 100_000, multiplier: 5 }
  },
  'anthropic.claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'anthropic.claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  'anthropic.claude-haiku-4-5-20251001-v1:0': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  'anthropic.claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
};
/**
 * A model missing from the list is priced as the dearest of it: a budget that counted it for nothing wouldn't hold.
 */
const HIGHEST_LIST_PRICES = Object.values(LIST_PRICES_USD_PER_MILLION_TOKENS).reduce((a, b) =>
  b.output > a.output ? b : a
);
const REGIONAL_PROFILE_PRICE_MULTIPLIER = 1.1;

/**
 * What Converse accepts: a document of 4.5 MB at most, 5 per request; an image of 3.75 MB and 8,000 pixels a side at
 * most, 20 per request.
 */
const MAX_DOCUMENT_BYTES = 4.5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
const MAX_IMAGE_PIXELS_PER_SIDE = 8000;
const MAX_DOCUMENTS_PER_REQUEST = 5;
const MAX_IMAGES_PER_REQUEST = 20;

/**
 * The formats Converse accepts as a document.
 */
export const AI_DOCUMENT_FORMATS = ['pdf', 'csv', 'doc', 'docx', 'xls', 'xlsx', 'html', 'txt', 'md'] as const;
/**
 * The formats Converse accepts as an image.
 */
export const AI_IMAGE_FORMATS = ['png', 'jpeg', 'gif', 'webp'] as const;
export type AIDocumentFormat = (typeof AI_DOCUMENT_FORMATS)[number] | (typeof AI_IMAGE_FORMATS)[number];

/**
 * The defaults of a page rendering: enough resolution to read a document's text, a size well within the images' limit.
 */
const DEFAULT_PAGES_MAX = 10;
const DEFAULT_PAGES_DPI = 150;
const DEFAULT_PAGES_JPEG_QUALITY = 75;
const DEFAULT_PAGES_TIMEOUT_MS = 60 * 1000;

const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_JOB_TTL_DAYS = 30;
const DEFAULT_MAX_ATTEMPTS = 2;
/**
 * The kill switch and the budget are read from SSM once a minute at most: a change reaches a warm function within it.
 */
const PARAMETERS_CACHE_MS = 60 * 1000;
/**
 * A failed job comes back after these seconds, not after the queue's visibility timeout.
 */
const RETRY_DELAY_SECONDS = 5;
/**
 * A worker is stopped this long before the function's timeout, so that its job is settled instead of cut.
 */
const TIMEOUT_MARGIN_MS = 5000;
/**
 * A job still pending after this long is lost (its function was cut on every attempt, or its message never arrived):
 * it may be queued again.
 */
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;
const METRICS_NAMESPACE = 'IDEA/AI';
/**
 * The partition of the jobs table that holds the estimated spend: the stage's, one item per month (`YYYY-MM`), and each
 * function's, one item per day (`<feature>#YYYY-MM-DD`).
 */
const SPEND_PARTITION = '_spend';
const SPEND_TTL_DAYS = 400;
/**
 * The stop reasons of an answer to read; any other (a content filter, a refusal, a malformed output) is the model
 * declining the request.
 */
const ANSWER_STOP_REASONS = ['end_turn', 'tool_use', 'stop_sequence', 'max_tokens'];

/**
 * The configuration of an AI function, as the starter's `AIFunction` construct sets it in `AI_FUNCTIONS` (a JSON object
 * by feature) on the function itself and on the API's functions, which queue its jobs and read them.
 */
export interface AIFunctionConfig {
  /**
   * The function's name, e.g. `ddtReader`: the metrics' dimension, the jobs' partition, the kill switch's path.
   */
  feature: string;
  /**
   * The URL of the queue the function's jobs are sent to.
   */
  queueUrl?: string;
  /**
   * The SSM parameter of the kill switch: `true` to run, anything else to skip every job.
   */
  killSwitchParameter?: string;
  /**
   * The alias a call uses when it names none (default: `balanced`).
   */
  alias?: AIAlias;
  /**
   * The models by alias, each a profile of the project's catalog: the starter's `AIFunction` writes the catalog's, with
   * the function's own over them. An alias without a model is a configuration error.
   */
  models?: Partial<Record<AIAlias, string>>;
  /**
   * The share of the stage's monthly budget the function may spend in a day, UTC (e.g. `0.1`): reached, its jobs are
   * skipped until the next day, so that one function can't spend the stage's month alone. Without it (or at `1` and
   * over), the month's budget alone.
   */
  dailyBudgetShare?: number;
  /**
   * `telemetry` (default): the jobs keep status, output, usage and model; `trace`: the prompt's text and the documents
   * by reference too and, of a job that failed on its answer, the answer and what it was refused for.
   */
  logLevel?: 'telemetry' | 'trace';
  /**
   * How long a job's record lives, in days (default: 30).
   */
  jobTTLDays?: number;
  /**
   * How many times the queue delivers a job before it goes to the dead-letter queue (default: 2): on the last one, a
   * failure settles the job as `FAILED`.
   */
  maxAttempts?: number;
}

/**
 * A document or an image to send to the model, as bytes or as an object in S3.
 */
export interface AIDocument {
  /**
   * The name the model sees, and the trace keeps: a neutral one (`document`, `delivery note`), never the name of the
   * file a user uploaded, which would reach the model as an instruction could. Letters, digits, spaces, hyphens,
   * parentheses and brackets; sanitized otherwise.
   */
  name: string;
  format: AIDocumentFormat;
  bytes?: Uint8Array;
  s3?: { bucket: string; key: string };
  /**
   * The project's reference for the trace (e.g. the attachment's id): the trace never holds the content.
   */
  ref?: string;
  /**
   * For a PDF: render its pages to images (Ghostscript, `/opt/bin/gs`, the starter's layer) instead of sending the file.
   * The default renders only a file larger than Converse accepts; `always` renders every PDF, which is the only way to
   * know how many pages it has: a function with a limit of pages asks for it, with the limit as `max`. `max` pages
   * (default 10) at `dpi` (default 150), JPEG at `quality` (75), within `timeoutMs` (a minute).
   */
  pages?: { always?: boolean; max?: number; dpi?: number; quality?: number; timeoutMs?: number };
}

/**
 * A document ready to be sent: its content blocks and what is known of it, for the trace and for the project's checks
 * (e.g. a document longer than the function admits).
 */
export interface AIPreparedDocument {
  name: string;
  format: AIDocumentFormat;
  /**
   * The size of what was loaded, in bytes.
   */
  bytes: number;
  ref?: string;
  /**
   * Only for a PDF rendered to pages: how many pages were rendered, and whether the document has more than those.
   */
  pagesRendered?: number;
  hasMorePages?: boolean;
  blocks: BedrockRuntime.ContentBlock[];
}

export interface AIMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface AIInvokeParams<T = any> {
  /**
   * The model, by alias (default: the function's, else `balanced`).
   */
  alias?: AIAlias;
  /**
   * The system prompt.
   */
  system?: string;
  /**
   * A single user message; or `messages`, a conversation. The documents go with the last user message.
   */
  prompt?: string;
  messages?: AIMessage[];
  documents?: (AIDocument | AIPreparedDocument)[];
  /**
   * The JSON schema of the output: the model answers through a tool with this schema, and `output` is its input, once
   * checked against the schema (types, required and unknown properties, enums, items: what the shape of an answer needs;
   * formats and ranges are for `validate`) and against `validate`. Without a schema, `output` is the model's text.
   */
  schema?: Record<string, any>;
  schemaName?: string;
  schemaDescription?: string;
  /**
   * Have Bedrock enforce the schema while the model writes (`strict`): the catalog's models accept it, within the
   * schemas strict tools admit.
   */
  strict?: boolean;
  /**
   * The project's checks on an output of the right shape (e.g. the ids it names exist): the problems found. An output
   * refused, by the schema or by these, is asked again once, with the problems; then `AIError('SCHEMA')` or
   * `AIError('VALIDATION')`.
   */
  validate?: (output: T) => string[];
  maxOutputTokens?: number;
  /**
   * The version of the prompt, for the trace and the jobs.
   */
  promptVersion?: string;
}

/**
 * What a call spent and sent, whether it ended well or not.
 */
export interface AIPartialResult {
  model: string;
  usage: AIUsage;
  latencyMs: number;
  promptVersion?: string;
  /**
   * The prompt's text and the documents by reference and, of an answer refused, the answer and its problems: for the
   * trace, when the function keeps one.
   */
  trace: AITrace;
}

export interface AIInvokeResult<T = any> extends AIPartialResult {
  output: T;
  /**
   * The text the model answered with, if any (besides the tool's input).
   */
  text?: string;
  stopReason: string;
  /**
   * The documents as sent, by reference.
   */
  documents: Omit<AIPreparedDocument, 'blocks'>[];
}

/**
 * What a job's worker returns: the output to store (through idea-aws's DynamoDB, which reads an empty string back as
 * `null`) and the calls it made, for usage, model and trace.
 */
export interface AIJobWork {
  output: any;
  result?: AIInvokeResult | AIInvokeResult[];
  promptVersion?: string;
}
export type AIJobWorker = (job: AIJob, ai: AI) => Promise<AIJobWork>;

export type AIErrorCode = 'CONFIG' | 'DOCUMENT' | 'SCHEMA' | 'VALIDATION' | 'REFUSED' | 'MODEL' | 'TIMEOUT' | 'BUDGET';
/**
 * The errors whose cause is the content: a document that can't be sent or that Bedrock refuses, an answer refused twice
 * or cut, a request the model declines. Another attempt would cost the same and end the same, and they say nothing of
 * the function's health.
 */
const CONTENT_ERROR_CODES: AIErrorCode[] = ['DOCUMENT', 'SCHEMA', 'VALIDATION', 'REFUSED'];

/**
 * An error of the AI module, with a code the caller can act on.
 */
export class AIError extends Error {
  /**
   * What was wrong, for the caller. It may quote the model's answer: kept out of the error's message and of what a log
   * serializes.
   */
  details?: string[];
  /**
   * What the call had spent and sent when it failed: out of the logs too.
   */
  partial?: AIPartialResult;

  constructor(
    public code: AIErrorCode,
    message: string,
    options?: ErrorOptions & { details?: string[] }
  ) {
    super(message, options);
    this.name = 'AIError';
    if (options?.details) Object.defineProperty(this, 'details', { value: options.details, enumerable: false });
  }

  withPartial(partial: AIPartialResult): this {
    Object.defineProperty(this, 'partial', { value: partial, enumerable: false, configurable: true });
    return this;
  }
}
/**
 * Thrown by a worker to settle its job as `SKIPPED`, with the reason (e.g. `TOO_LONG`): no attempt follows.
 */
export class AISkipError extends Error {
  constructor(public reason: string) {
    super(`Job skipped: ${reason}`);
    this.name = 'AISkipError';
  }
}

/**
 * The client of IDEA's AI standard: a model on Amazon Bedrock (Converse, through the EU cross-region inference
 * profiles), the jobs of an AI function (queued, run, settled) and their outcomes, the kill switch, the budgets, the
 * metrics. It reads its configuration from the environment the starter's `AIFunction` construct sets:
 * `AI_FUNCTIONS`, `AI_JOBS_TABLE`, `AI_BUDGET_PARAMETER`, `AI_REGION`, `AI_FEATURE` (the function's own), `PROJECT`,
 * `STAGE`.
 */
export class AI {
  client: BedrockRuntime.BedrockRuntimeClient;
  readonly feature: string;
  readonly config: AIFunctionConfig;
  readonly project = process.env.PROJECT ?? 'unknownProject';
  readonly stage = process.env.STAGE ?? 'unknownStage';
  readonly jobsTable = process.env.AI_JOBS_TABLE;

  protected ddb: DynamoDB;
  protected s3: S3;
  protected ssm: SystemsManager;
  protected sqs: AWSSQS.SQSClient;
  protected metrics: Metrics;
  protected logger = new LambdaLogger();
  protected killSwitch: { value: boolean; readAt: number; read: boolean } | null = null;
  protected budget: { value: number; readAt: number; read: boolean } | null = null;
  protected modelsWithoutPrice = new Set<string>();

  /**
   * @param feature the AI function (default: `AI_FEATURE`, the function's own)
   * @param options a configuration over the environment's, the region of the models (default: `AI_REGION`, else
   * `eu-central-1`), the clients to reuse
   */
  constructor(
    feature?: string,
    options: { config?: Partial<AIFunctionConfig>; region?: string; ddb?: DynamoDB; s3?: S3; ssm?: SystemsManager } = {}
  ) {
    this.feature = feature ?? options.config?.feature ?? process.env.AI_FEATURE;
    if (!this.feature) throw new AIError('CONFIG', 'Missing AI feature');
    this.config = { ...this.readConfigFromEnv(this.feature), ...options.config, feature: this.feature };
    const region = options.region ?? process.env.AI_REGION ?? 'eu-central-1';
    // the throttles of a shared quota are the normal case of a burst: the client tries again, with backoff
    this.client = new BedrockRuntime.BedrockRuntimeClient({ region, maxAttempts: 4, retryMode: 'adaptive' });
    this.sqs = new AWSSQS.SQSClient();
    this.ddb = options.ddb ?? new DynamoDB();
    this.s3 = options.s3 ?? new S3();
    this.ssm = options.ssm ?? new SystemsManager();
    this.metrics = new Metrics({ namespace: METRICS_NAMESPACE });
    // powertools adds a `service` dimension of its own: the alarms read exactly these three
    this.metrics.clearDefaultDimensions();
    this.metrics.setDefaultDimensions({ project: this.project, stage: this.stage, feature: this.feature });
  }

  protected readConfigFromEnv(feature: string): AIFunctionConfig {
    let configs: Record<string, AIFunctionConfig> = {};
    try {
      configs = process.env.AI_FUNCTIONS ? JSON.parse(process.env.AI_FUNCTIONS) : {};
    } catch (error: any) {
      throw new AIError('CONFIG', 'Invalid AI_FUNCTIONS', { cause: error });
    }
    return { feature, ...(configs[feature] ?? {}) };
  }

  /**
   * The model an alias resolves to, from the project's catalog.
   */
  getModel(alias: AIAlias = this.config.alias ?? 'balanced'): string {
    const model = this.config.models?.[alias];
    if (!model) throw new AIError('CONFIG', `No model for the alias ${alias}`);
    return model;
  }

  //
  // INVOKE
  //

  /**
   * Call a model of the catalog: a prompt, optionally with documents and images, and the schema of the answer.
   * The result carries the checked output, the usage and the cost estimated from it, and the trace of what was sent; an
   * error carries what the call had spent and sent (`partial`). Nothing of the content reaches the logs.
   */
  async invoke<T = any>(params: AIInvokeParams<T>): Promise<AIInvokeResult<T>> {
    const model = this.getModel(params.alias);
    if (!(await this.isWithinBudget()))
      throw new AIError('BUDGET', "A budget of the AI functions is reached: the stage's month, or the function's day");
    const prepared = await Promise.all((params.documents ?? []).map(d => this.loadDocument(d)));
    this.checkDocumentsLimits(prepared);

    const messages = this.buildMessages(params, prepared);
    const system: BedrockRuntime.SystemContentBlock[] = [];
    if (params.system) system.push({ text: params.system });

    const schemaName = params.schema ? (params.schemaName ?? 'output') : undefined;
    let toolConfig: BedrockRuntime.ToolConfiguration;
    if (params.schema) {
      // Claude Sonnet 5.5 and Opus 5.5 answer a forced tool choice with a 400: the instruction does its work, and a text
      // answer is asked again as a tool call
      system.push({
        text: `Answer only by calling the tool "${schemaName}" with the result; never answer with text.`
      });
      toolConfig = {
        tools: [
          {
            toolSpec: {
              name: schemaName,
              description: params.schemaDescription ?? 'The result, in the required structure.',
              inputSchema: { json: params.schema },
              ...(params.strict ? { strict: true } : {})
            }
          }
        ],
        toolChoice: { auto: {} }
      };
    }

    const inferenceConfig: BedrockRuntime.InferenceConfiguration = {
      // no sampling parameters: the catalog's 5.5 models refuse any value but their default
      maxTokens: params.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
    };

    const documents = prepared.map(d => ({
      name: d.name,
      format: d.format,
      bytes: d.bytes,
      ref: d.ref,
      pagesRendered: d.pagesRendered,
      hasMorePages: d.hasMorePages
    }));
    const usage = new AIUsage();
    let latencyMs = 0;
    let calls = 0;
    let stopReason: string;
    let text: string;
    let output: T;
    let problems: string[] = [];
    let problemsCode: 'SCHEMA' | 'VALIDATION' = 'SCHEMA';
    let refusedOutput: any;
    let toolUseIdsToAnswer: string[] = [];
    const partial = (): AIPartialResult => ({
      model,
      usage,
      latencyMs,
      promptVersion: params.promptVersion,
      trace: new AITrace({
        system: params.system,
        prompt: (params.messages ?? [{ role: 'user', text: params.prompt }])
          .filter(m => m.role === 'user')
          .map(m => m.text)
          .join('\n'),
        documents: documents.map(d => ({ name: d.name, format: d.format, bytes: d.bytes, ref: d.ref })),
        schema: schemaName,
        problems,
        refusedOutput
      })
    });

    try {
      // a wrong answer (text instead of the tool, an output the schema or the project refuses) is asked again once,
      // with the reason
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (problems.length) {
          const correction = `The previous answer is not acceptable: ${problems.join('; ')}. Answer again, calling the tool "${schemaName}" with a corrected result.`;
          messages.push({
            role: 'user',
            // the model refuses a conversation where a tool's call isn't followed by its result: the correction is it
            content: toolUseIdsToAnswer.length
              ? toolUseIdsToAnswer.map(toolUseId => ({
                  toolResult: { toolUseId, status: 'error' as const, content: [{ text: correction }] }
                }))
              : [{ text: correction }]
          });
        }
        const response = await this.converse({ modelId: model, system, messages, inferenceConfig, toolConfig });
        calls++;
        usage.add(this.usageOf(model, response.usage));
        latencyMs += response.metrics?.latencyMs ?? 0;
        stopReason = response.stopReason;
        if (!ANSWER_STOP_REASONS.includes(stopReason))
          throw new AIError('REFUSED', `The model declined the request: ${stopReason}`);
        const content = response.output?.message?.content ?? [];
        text = content
          .filter(b => b.text)
          .map(b => b.text)
          .join('\n');
        if (!params.schema) {
          output = text as any;
          break;
        }
        // asking again would be cut again, at the same cost
        if (stopReason === 'max_tokens') throw new AIError('SCHEMA', 'The answer was cut at the limit of its tokens');

        const toolUse = content.find(b => b.toolUse && b.toolUse.name === schemaName)?.toolUse;
        output = (toolUse?.input as T) ?? this.parseJSONFromText<T>(text);
        problemsCode = 'SCHEMA';
        if (output === undefined) problems = ['the answer was text, not a call of the tool'];
        else {
          problems = checkAgainstSchema(output, params.schema);
          if (!problems.length && params.validate) {
            problemsCode = 'VALIDATION';
            problems = this.runProjectValidation(params.validate, output);
          }
        }
        if (!problems.length) break;

        this.metrics.addMetric(
          problemsCode === 'SCHEMA' ? 'SchemaFailures' : 'ValidationFailures',
          MetricUnit.Count,
          1
        );
        refusedOutput = output ?? text;
        // the model's own answer stays in the conversation, so that the correction refers to it
        messages.push({ role: 'assistant', content: content.length ? content : [{ text: '(no answer)' }] });
        toolUseIdsToAnswer = content.filter(b => b.toolUse).map(b => b.toolUse.toolUseId);
      }
      if (problems.length)
        throw new AIError(problemsCode, `The model's answer was refused (${problems.length} problems)`, {
          details: problems
        });
    } catch (error: any) {
      throw error instanceof AIError ? error.withPartial(partial()) : error;
    } finally {
      // what was spent counts whatever the call's end
      if (calls) {
        await this.addToSpend(usage.estimatedCostUSD);
        this.emitInvocationMetrics(model, usage, latencyMs, calls);
        this.logger.debug('AI invoke', {
          feature: this.feature,
          model,
          calls,
          latencyMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          stopReason
        });
      }
    }

    return { ...partial(), output, text: text || undefined, stopReason, documents };
  }

  /**
   * The project's own checks: one that throws (on a shape it didn't expect) refuses the answer as its problems do.
   */
  protected runProjectValidation<T>(validate: (output: T) => string[], output: T): string[] {
    try {
      return validate(output) ?? [];
    } catch (error: any) {
      return [`the result could not be checked (${error?.name ?? 'error'})`];
    }
  }

  protected async converse(input: BedrockRuntime.ConverseCommandInput): Promise<BedrockRuntime.ConverseCommandOutput> {
    try {
      return await this.client.send(new BedrockRuntime.ConverseCommand(input));
    } catch (error: any) {
      const name = error?.name ?? 'Error';
      this.metrics.addMetric('Errors', MetricUnit.Count, 1);
      if (name === 'ThrottlingException') this.metrics.addMetric('Throttles', MetricUnit.Count, 1);
      this.metrics.publishStoredMetrics();
      // the service's own words (never the content): which policy refused, which limit was passed
      this.logger.warn('AI model call refused', null, {
        feature: this.feature,
        model: input.modelId,
        errorName: name,
        httpStatus: error?.$metadata?.httpStatusCode,
        awsRequestId: error?.$metadata?.requestId,
        errorMessage: String(error?.message ?? '').slice(0, 300)
      });
      // a request with a file that Bedrock finds invalid is refused for the file (corrupt, protected, out of the
      // limits): without one, it is the request that is wrong
      const hasFiles = (input.messages ?? []).some(m => (m.content ?? []).some(b => b.document || b.image));
      const code: AIErrorCode = name === 'ValidationException' && hasFiles ? 'DOCUMENT' : 'MODEL';
      throw new AIError(code, `The model refused the call: ${name}`, { cause: error });
    }
  }

  protected buildMessages(params: AIInvokeParams, documents: AIPreparedDocument[]): BedrockRuntime.Message[] {
    const source: AIMessage[] = params.messages ?? (params.prompt ? [{ role: 'user', text: params.prompt }] : []);
    const messages: BedrockRuntime.Message[] = source.map(m => ({ role: m.role, content: [{ text: m.text }] }));
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    if (!lastUser) throw new AIError('CONFIG', 'Missing a user message');
    // the documents go before the text, as the documentation suggests for the model's attention
    lastUser.content = [...documents.flatMap(d => d.blocks), ...lastUser.content];
    return messages;
  }

  protected parseJSONFromText<T>(text: string): T | undefined {
    if (!text) return undefined;
    const candidate = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  //
  // DOCUMENTS
  //

  /**
   * Load a document and make it ready to send: from S3 if it isn't given as bytes, and for a PDF too large for Converse
   * (or asked so) as the images of its pages. A worker can call it before `invoke`, to decide on the page count, which
   * is known only for a PDF rendered to pages (`pages.always`).
   */
  async loadDocument(doc: AIDocument | AIPreparedDocument): Promise<AIPreparedDocument> {
    if ('blocks' in doc) return doc;
    if (!AI_DOCUMENT_FORMATS.includes(doc.format as any) && !AI_IMAGE_FORMATS.includes(doc.format as any))
      throw new AIError('DOCUMENT', `Unsupported format: ${doc.format}`);

    const name = this.sanitizeDocumentName(doc.name);
    let bytes = doc.bytes;
    if (!bytes) {
      if (!doc.s3) throw new AIError('DOCUMENT', 'A document has no content');
      const { Body } = await this.s3.getObject({ bucket: doc.s3.bucket, key: doc.s3.key });
      bytes = await Body.transformToByteArray();
    }
    const isImage = AI_IMAGE_FORMATS.includes(doc.format as any);

    if (isImage) {
      if (bytes.length > MAX_IMAGE_BYTES) throw new AIError('DOCUMENT', 'An image is too large');
      const format = doc.format as BedrockRuntime.ImageFormat;
      return {
        name,
        format: doc.format,
        bytes: bytes.length,
        ref: doc.ref,
        blocks: [{ image: { format, source: { bytes } } }]
      };
    }

    const render = doc.format === 'pdf' && (doc.pages?.always || bytes.length > MAX_DOCUMENT_BYTES);
    if (render) {
      // a function asked to render and unable to is misconfigured; one that meets a file too large isn't
      if (!(await this.canRenderPages())) {
        if (doc.pages?.always) throw new AIError('CONFIG', 'Ghostscript is not available to render the pages');
        throw new AIError('DOCUMENT', 'A PDF is too large to send, and the function cannot render its pages');
      }
      const { pages, hasMorePages } = await this.renderPDFPages(bytes, doc.pages);
      return {
        name,
        format: doc.format,
        bytes: bytes.length,
        ref: doc.ref,
        pagesRendered: pages.length,
        hasMorePages,
        blocks: pages.map(page => ({ image: { format: 'jpeg', source: { bytes: page } } }))
      };
    }

    if (bytes.length > MAX_DOCUMENT_BYTES) throw new AIError('DOCUMENT', 'A document is too large');
    const format = doc.format as BedrockRuntime.DocumentFormat;
    return {
      name,
      format: doc.format,
      bytes: bytes.length,
      ref: doc.ref,
      blocks: [{ document: { name, format, source: { bytes } } }]
    };
  }

  /**
   * Whether the function can render the pages of a PDF: Ghostscript is where the starter's layer puts it (or `GS_PATH`).
   */
  async canRenderPages(): Promise<boolean> {
    try {
      await access(this.ghostscriptPath(), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  protected ghostscriptPath(): string {
    return process.env.GS_PATH ?? '/opt/bin/gs';
  }

  /**
   * Render the first pages of a PDF to JPEG images with Ghostscript, under `-dSAFER` as for any file a user uploaded
   * and within a time limit. One page more than `max` is tried, to tell whether the document has more.
   */
  async renderPDFPages(
    pdf: Uint8Array,
    options: { max?: number; dpi?: number; quality?: number; timeoutMs?: number } = {}
  ): Promise<{ pages: Uint8Array[]; hasMorePages: boolean }> {
    const max = options.max ?? DEFAULT_PAGES_MAX;
    const dpi = options.dpi ?? DEFAULT_PAGES_DPI;
    const quality = options.quality ?? DEFAULT_PAGES_JPEG_QUALITY;
    const dir = await mkdtemp(join(tmpdir(), 'ai-pages-'));
    try {
      const input = join(dir, 'input.pdf');
      await writeFile(input, pdf);
      await execFileAsync(
        this.ghostscriptPath(),
        [
          '-dSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-dQUIET',
          '-sDEVICE=jpeg',
          `-dJPEGQ=${quality}`,
          `-r${dpi}`,
          '-dFirstPage=1',
          `-dLastPage=${max + 1}`,
          `-sOutputFile=${join(dir, 'page-%04d.jpg')}`,
          input
        ],
        // a page that never ends (or a page as large as a wall) must not outlive the job
        { timeout: options.timeoutMs ?? DEFAULT_PAGES_TIMEOUT_MS, killSignal: 'SIGKILL' }
      );
      const files = (await readdir(dir)).filter(f => f.startsWith('page-')).sort();
      const pages = await Promise.all(files.slice(0, max).map(f => readFile(join(dir, f))));
      pages.forEach(page => {
        const size = jpegSize(page);
        const tooLarge =
          page.length > MAX_IMAGE_BYTES || (size && Math.max(size.width, size.height) > MAX_IMAGE_PIXELS_PER_SIDE);
        if (tooLarge) throw new AIError('DOCUMENT', 'A page is too large even rendered');
      });
      return { pages: pages.map(p => new Uint8Array(p)), hasMorePages: files.length > max };
    } catch (error: any) {
      if (error instanceof AIError) throw error;
      throw new AIError('DOCUMENT', 'The PDF could not be rendered', { cause: error });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  protected checkDocumentsLimits(documents: AIPreparedDocument[]): void {
    const blocks = documents.flatMap(d => d.blocks);
    if (blocks.filter(b => b.document).length > MAX_DOCUMENTS_PER_REQUEST)
      throw new AIError('DOCUMENT', `At most ${MAX_DOCUMENTS_PER_REQUEST} documents per call`);
    if (blocks.filter(b => b.image).length > MAX_IMAGES_PER_REQUEST)
      throw new AIError('DOCUMENT', `At most ${MAX_IMAGES_PER_REQUEST} images per call`);
  }

  protected sanitizeDocumentName(name: string): string {
    const clean = (name ?? 'document')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^a-zA-Z0-9 \-()[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return clean || 'document';
  }

  //
  // USAGE, COST AND METRICS
  //

  protected usageOf(model: string, tokens?: BedrockRuntime.TokenUsage): AIUsage {
    const usage = new AIUsage({
      inputTokens: tokens?.inputTokens ?? 0,
      outputTokens: tokens?.outputTokens ?? 0,
      cacheReadInputTokens: tokens?.cacheReadInputTokens ?? 0,
      cacheWriteInputTokens: tokens?.cacheWriteInputTokens ?? 0
    });
    usage.estimatedCostUSD = this.estimateCost(model, usage);
    return usage;
  }

  /**
   * The cost of a call from the list prices, for the metrics and the budgets: a model the list doesn't know
   * counts as its dearest.
   */
  estimateCost(model: string, usage: AIUsage): number {
    const geography = model.match(/^(eu|us|us-gov|apac|au|jp|global)\./)?.[1];
    const regional = !!geography && geography !== 'global';
    let prices = LIST_PRICES_USD_PER_MILLION_TOKENS[geography ? model.slice(geography.length + 1) : model];
    if (!prices) {
      prices = HIGHEST_LIST_PRICES;
      if (!this.modelsWithoutPrice.has(model)) {
        this.modelsWithoutPrice.add(model);
        this.logger.warn('AI model without a list price: counted as the dearest', null, { model });
      }
    }
    const promptTokens = usage.inputTokens + usage.cacheReadInputTokens + usage.cacheWriteInputTokens;
    const longPrompt = prices.longPrompt && promptTokens > prices.longPrompt.overTokens;
    const cost =
      (usage.inputTokens * prices.input +
        usage.outputTokens * prices.output +
        usage.cacheReadInputTokens * prices.cacheRead +
        usage.cacheWriteInputTokens * prices.cacheWrite) /
      1_000_000;
    return Number(
      (
        cost *
        (longPrompt ? prices.longPrompt.multiplier : 1) *
        (regional ? REGIONAL_PROFILE_PRICE_MULTIPLIER : 1)
      ).toFixed(6)
    );
  }

  /**
   * `Invocations` counts the calls to the model: an answer asked again is two.
   */
  protected emitInvocationMetrics(model: string, usage: AIUsage, latencyMs: number, calls: number): void {
    this.metrics.addMetadata('model', model);
    this.metrics.addMetric('Invocations', MetricUnit.Count, calls);
    this.metrics.addMetric('InputTokens', MetricUnit.Count, usage.inputTokens);
    this.metrics.addMetric('OutputTokens', MetricUnit.Count, usage.outputTokens);
    this.metrics.addMetric('CacheReadInputTokens', MetricUnit.Count, usage.cacheReadInputTokens);
    this.metrics.addMetric('CacheWriteInputTokens', MetricUnit.Count, usage.cacheWriteInputTokens);
    this.metrics.addMetric('LatencyMs', MetricUnit.Milliseconds, latencyMs);
    this.metrics.addMetric('EstimatedCostUSD', MetricUnit.Count, usage.estimatedCostUSD);
    this.metrics.publishStoredMetrics();
  }

  //
  // BUDGET
  //

  /**
   * The estimated cost of the model calls of the stage in the current month, in USD: what `invoke` adds up, call by
   * call, in the jobs table.
   */
  async getMonthSpendUSD(): Promise<number> {
    return this.getSpendUSD(this.currentMonth());
  }
  /**
   * The estimated cost of the function's model calls in the current day (UTC), in USD.
   */
  async getDaySpendUSD(): Promise<number> {
    return this.getSpendUSD(this.currentDayKey());
  }
  protected async getSpendUSD(key: string): Promise<number> {
    if (!this.jobsTable) return 0;
    try {
      const item = await this.ddb.get({ TableName: this.jobsTable, Key: { feature: SPEND_PARTITION, key } });
      return Number(item.estimatedCostUSD) || 0;
    } catch (error: any) {
      if (error?.message === 'Not found') return 0;
      throw error;
    }
  }
  /**
   * Whether the spend is still under the budgets: the stage's for the month and, with a `dailyBudgetShare`, the
   * function's share of it for the day (always, without a budget).
   */
  async isWithinBudget(): Promise<boolean> {
    if (!this.jobsTable) return true;
    const budgetUSD = await this.getBudgetUSD();
    if (budgetUSD === undefined) return true;
    const dayBudgetUSD = this.getDayBudgetUSD(budgetUSD);
    const [monthSpent, daySpent] = await Promise.all([
      this.getMonthSpendUSD(),
      dayBudgetUSD === undefined ? 0 : this.getDaySpendUSD()
    ]);
    return monthSpent < budgetUSD && (dayBudgetUSD === undefined || daySpent < dayBudgetUSD);
  }
  protected getDayBudgetUSD(budgetUSD: number): number | undefined {
    const share = Number(this.config.dailyBudgetShare);
    return share > 0 && share < 1 ? budgetUSD * share : undefined;
  }
  /**
   * The stage's monthly budget for its AI functions, in USD of estimated cost: the SSM parameter that
   * `AI_BUDGET_PARAMETER` names (read once a minute at most), else `AI_BUDGET_USD`; with neither, nothing is capped.
   * A parameter never read, or never a number, caps at zero: an unknown budget must not mean no budget.
   */
  async getBudgetUSD(): Promise<number | undefined> {
    const parameter = process.env.AI_BUDGET_PARAMETER;
    if (!parameter) {
      const fixed = process.env.AI_BUDGET_USD;
      if (fixed === undefined || fixed === '') return undefined;
      return Number.isFinite(Number(fixed)) && Number(fixed) >= 0 ? Number(fixed) : 0;
    }
    if (this.budget && Date.now() - this.budget.readAt < PARAMETERS_CACHE_MS) return this.budget.value;
    try {
      const read = Number(await this.ssm.getParameterByName(parameter, { noCache: true }));
      if (!Number.isFinite(read) || read < 0) throw new Error('Not a budget');
      this.budget = { value: read, readAt: Date.now(), read: true };
    } catch (error: any) {
      // a reading that fails once keeps the last good value: only a budget never read caps at zero
      this.logger.warn('AI budget unreadable', error, { feature: this.feature, keptLast: !!this.budget?.read });
      this.budget = { value: this.budget?.read ? this.budget.value : 0, readAt: Date.now(), read: !!this.budget?.read };
    }
    return this.budget.value;
  }
  /**
   * Whether the function can run now and, if not, why: its kill switch is off (`DISABLED`), a budget is reached
   * (`BUDGET`: the stage's month, or the function's day), or neither could be told (`UNAVAILABLE`). For the API that tells the app, so that it says "not
   * available" instead of queuing a job that would be skipped: it never throws.
   */
  async getAvailability(): Promise<{ available: boolean; reason?: 'DISABLED' | 'BUDGET' | 'UNAVAILABLE' }> {
    try {
      const enabled = await this.isEnabled();
      if (this.killSwitch && !this.killSwitch.read) return { available: false, reason: 'UNAVAILABLE' };
      if (!enabled) return { available: false, reason: 'DISABLED' };
      const withinBudget = await this.isWithinBudget();
      if (this.budget && !this.budget.read) return { available: false, reason: 'UNAVAILABLE' };
      if (!withinBudget) return { available: false, reason: 'BUDGET' };
      return { available: true };
    } catch (error: any) {
      this.logger.warn('AI availability unknown', error, { feature: this.feature });
      return { available: false, reason: 'UNAVAILABLE' };
    }
  }

  protected currentMonth(): string {
    return new Date().toISOString().slice(0, 7);
  }
  protected currentDayKey(): string {
    return `${this.feature}#${new Date().toISOString().slice(0, 10)}`;
  }
  /**
   * Best effort: a call that was made and paid is not failed for its accounting. The call that takes a spend over its
   * budget says so (`BudgetReached`), for the alarm.
   */
  protected async addToSpend(costUSD: number): Promise<void> {
    if (!this.jobsTable || !costUSD) return;
    const budgetUSD = await this.getBudgetUSD();
    const dayBudgetUSD = budgetUSD === undefined ? undefined : this.getDayBudgetUSD(budgetUSD);
    const add = async (scope: 'month' | 'day', key: string, limitUSD?: number): Promise<void> => {
      try {
        const { Attributes } = await this.ddb.update({
          TableName: this.jobsTable,
          Key: { feature: SPEND_PARTITION, key },
          UpdateExpression: 'ADD estimatedCostUSD :cost SET expiresAt = if_not_exists(expiresAt, :expiresAt)',
          ExpressionAttributeValues: {
            ':cost': costUSD,
            ':expiresAt': Math.floor(Date.now() / 1000) + SPEND_TTL_DAYS * 24 * 60 * 60
          },
          ReturnValues: 'UPDATED_NEW'
        });
        const spent = Number(Attributes?.estimatedCostUSD);
        if (limitUSD !== undefined && spent >= limitUSD && spent - costUSD < limitUSD) {
          this.logger.info('AI budget reached', { feature: this.feature, scope, limitUSD });
          this.metrics.addMetric('BudgetReached', MetricUnit.Count, 1);
          this.metrics.publishStoredMetrics();
        }
      } catch (error: any) {
        this.logger.warn('AI spend not added', error, { feature: this.feature, scope });
      }
    };
    await Promise.all([
      add('month', this.currentMonth(), budgetUSD),
      ...(dayBudgetUSD !== undefined ? [add('day', this.currentDayKey(), dayBudgetUSD)] : [])
    ]);
  }
  protected async skipForBudget(key: string): Promise<void> {
    await this.settleJob(key, { status: AIJobStatus.SKIPPED, skipReason: 'BUDGET' });
    this.metrics.addMetric('JobsSkipped', MetricUnit.Count, 1);
    this.metrics.addMetric('BudgetReached', MetricUnit.Count, 1);
    this.metrics.publishStoredMetrics();
  }

  //
  // KILL SWITCH
  //

  /**
   * Whether the function may run: its kill switch (the SSM parameter) reads `true`. Read once a minute at most; a
   * parameter that was never read counts as off, one that fails to read once keeps its last value.
   */
  async isEnabled(): Promise<boolean> {
    if (!this.config.killSwitchParameter) return true;
    if (this.killSwitch && Date.now() - this.killSwitch.readAt < PARAMETERS_CACHE_MS) return this.killSwitch.value;
    try {
      const value = (await this.ssm.getParameterByName(this.config.killSwitchParameter, { noCache: true })) === 'true';
      this.killSwitch = { value, readAt: Date.now(), read: true };
    } catch (error: any) {
      this.logger.warn('AI kill switch unreadable', error, {
        feature: this.feature,
        keptLast: !!this.killSwitch?.read
      });
      this.killSwitch = {
        value: this.killSwitch?.read ? this.killSwitch.value : false,
        readAt: Date.now(),
        read: !!this.killSwitch?.read
      };
    }
    return this.killSwitch.value;
  }

  //
  // JOBS
  //

  /**
   * Queue a job of the function: its record is written once per key, then the message goes to the function's queue.
   * A second call for the same key returns the job as it is, without queuing it again; with `again`, a job that failed
   * or was skipped (e.g. the function was off), or one left pending for a day, is queued once more; a done one never.
   */
  async enqueueJob(params: { key: string; context?: Record<string, string>; again?: boolean }): Promise<AIJob> {
    if (!this.jobsTable || !this.config.queueUrl)
      throw new AIError('CONFIG', 'The function has no jobs table or queue');
    if (!params.key) throw new AIError('CONFIG', 'Missing job key');
    const ttlDays = this.config.jobTTLDays ?? DEFAULT_JOB_TTL_DAYS;
    const job = new AIJob({
      feature: this.feature,
      key: params.key,
      status: AIJobStatus.PENDING,
      context: params.context ?? {},
      attempts: 0,
      createdAt: nowISOString(),
      expiresAt: Math.floor(Date.now() / 1000) + ttlDays * 24 * 60 * 60
    });
    const Key = { feature: this.feature, key: params.key };
    try {
      await this.ddb.put({
        TableName: this.jobsTable,
        Item: job,
        ConditionExpression: 'attribute_not_exists(#feature)',
        ExpressionAttributeNames: { '#feature': 'feature' }
      });
    } catch (error: any) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      const existing = await this.getJob(params.key, { consistent: true });
      const lost =
        existing?.status === AIJobStatus.PENDING &&
        Date.now() - new Date(existing.createdAt).getTime() > STALE_PENDING_MS;
      const canRunAgain = existing && ([AIJobStatus.FAILED, AIJobStatus.SKIPPED].includes(existing.status) || lost);
      if (!params.again || !canRunAgain) return existing;
      try {
        // on the job as read: of two requests to run it again, one queues it
        await this.ddb.put({
          TableName: this.jobsTable,
          Item: job,
          ConditionExpression: '#status = :status AND createdAt = :createdAt',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':status': existing.status, ':createdAt': existing.createdAt }
        });
      } catch (conflict: any) {
        if (conflict?.name === 'ConditionalCheckFailedException') return this.getJob(params.key, { consistent: true });
        throw conflict;
      }
    }
    try {
      await this.sqs.send(
        new AWSSQS.SendMessageCommand({
          QueueUrl: this.config.queueUrl,
          MessageBody: JSON.stringify({ feature: this.feature, key: params.key })
        })
      );
    } catch (error: any) {
      // a record without a message would wait forever: the caller may queue again
      await this.ddb.delete({ TableName: this.jobsTable, Key });
      throw error;
    }
    this.metrics.addMetric('JobsQueued', MetricUnit.Count, 1);
    this.metrics.publishStoredMetrics();
    return job;
  }

  /**
   * A job of the function by its key, or `null`. The trace stays in the back-end unless asked; `consistent` reads the
   * job as just written.
   */
  async getJob(key: string, options: { withTrace?: boolean; consistent?: boolean } = {}): Promise<AIJob | null> {
    if (!this.jobsTable) throw new AIError('CONFIG', 'The function has no jobs table');
    try {
      const item = await this.ddb.get({
        TableName: this.jobsTable,
        Key: { feature: this.feature, key },
        ConsistentRead: !!options.consistent
      });
      const job = new AIJob(item);
      return options.withTrace ? job : job.hideTrace();
    } catch (error: any) {
      if (error?.message === 'Not found') return null;
      throw error;
    }
  }

  /**
   * Record what a person did with a job's output, when the back-end saves their decision: the function's quality
   * metric. Best effort: a job that isn't there (never queued, or expired) or a write that fails doesn't fail the
   * decision being saved, and the metric counts the outcome all the same.
   */
  async recordOutcome(key: string, outcome: AIOutcome): Promise<void> {
    const metric = { ACCEPTED: 'OutcomeAccepted', CORRECTED: 'OutcomeCorrected', REJECTED: 'OutcomeRejected' }[outcome];
    try {
      if (metric) {
        this.metrics.addMetric(metric, MetricUnit.Count, 1);
        this.metrics.publishStoredMetrics();
      }
      if (!this.jobsTable || !key) return;
      await this.ddb.update({
        TableName: this.jobsTable,
        Key: { feature: this.feature, key },
        UpdateExpression: 'SET outcome = :outcome, outcomeAt = :now',
        ConditionExpression: 'attribute_exists(#feature)',
        ExpressionAttributeNames: { '#feature': 'feature' },
        ExpressionAttributeValues: { ':outcome': outcome, ':now': nowISOString() }
      });
    } catch (error: any) {
      if (error?.name === 'ConditionalCheckFailedException') return;
      this.logger.warn('AI outcome not recorded', error, { feature: this.feature });
    }
  }

  /**
   * Run the jobs an SQS event delivers, each through the function's `worker`, and settle them: `DONE` with the output;
   * `SKIPPED` when the function is off, a budget is reached (the stage's month or the function's day) or the worker
   * throws `AISkipError`; `FAILED` at once when the content is the problem, else on the last attempt, after which SQS
   * moves the message to the dead-letter queue. With the Lambda's `context`, a worker running out of time is settled
   * before the timeout cuts it.
   */
  async handleJobs(
    event: SQSEvent,
    worker: AIJobWorker,
    context?: { getRemainingTimeInMillis: () => number }
  ): Promise<SQSBatchResponse> {
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    for (const record of event.Records) {
      try {
        await this.runJob(record, worker, context);
      } catch (error: any) {
        this.logger.error('AI job attempt failed', error, { feature: this.feature, messageId: record.messageId });
        this.metrics.addMetric('JobAttemptsFailed', MetricUnit.Count, 1);
        this.metrics.publishStoredMetrics();
        await this.retrySoon(record);
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  }

  protected async runJob(
    record: SQSRecord,
    worker: AIJobWorker,
    context?: { getRemainingTimeInMillis: () => number }
  ): Promise<void> {
    let message: { feature: string; key: string };
    try {
      message = JSON.parse(record.body);
    } catch {
      message = null;
    }
    if (!message || message.feature !== this.feature || !message.key) {
      this.logger.warn('AI job message not of this function: dropped', null, { messageId: record.messageId });
      return;
    }
    // as just written: the message can arrive before the job's record reaches every replica
    const job = await this.getJob(message.key, { withTrace: true, consistent: true });
    if (!job || !job.isPending()) return;

    const attempt = Number(record.attributes?.ApproximateReceiveCount ?? 1);
    const lastAttempt = attempt >= (this.config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    const startedAt = Date.now();
    await this.updateJob(job.key, 'SET attempts = :attempts, startedAt = :startedAt', {
      ':attempts': attempt,
      ':startedAt': nowISOString()
    });

    if (!(await this.isEnabled())) {
      await this.settleJob(job.key, { status: AIJobStatus.SKIPPED, skipReason: 'DISABLED' });
      this.metrics.addMetric('JobsSkipped', MetricUnit.Count, 1);
      this.metrics.publishStoredMetrics();
      return;
    }
    if (!(await this.isWithinBudget())) return this.skipForBudget(job.key);

    let work: AIJobWork;
    try {
      work = await this.withinTheTimeLeft(worker(job, this), context);
    } catch (error: any) {
      if (error instanceof AISkipError) {
        await this.settleJob(job.key, { status: AIJobStatus.SKIPPED, skipReason: error.reason });
        this.metrics.addMetric('JobsSkipped', MetricUnit.Count, 1);
        this.metrics.publishStoredMetrics();
        return;
      }
      if (error instanceof AIError && error.code === 'BUDGET') return this.skipForBudget(job.key);

      const isAIError = error instanceof AIError;
      const contentIsTheProblem = isAIError && CONTENT_ERROR_CODES.includes(error.code);
      // a document that takes too long on every attempt says nothing of the function's health: it fails without the
      // dead-letter queue, which holds what a person has to look into
      const tooSlowForGood = isAIError && error.code === 'TIMEOUT' && lastAttempt;
      if (contentIsTheProblem || tooSlowForGood || lastAttempt) {
        await this.settleJob(job.key, {
          status: AIJobStatus.FAILED,
          error: isAIError ? error.code : (error?.name ?? 'Error'),
          durationMs: Date.now() - startedAt,
          ...this.jobFieldsOf(isAIError && error.partial ? [error.partial] : [])
        });
        this.metrics.addMetric('JobsFailed', MetricUnit.Count, 1);
        if (tooSlowForGood) this.metrics.addMetric('JobAttemptsFailed', MetricUnit.Count, 1);
        this.metrics.publishStoredMetrics();
      }
      if (contentIsTheProblem || tooSlowForGood) return;
      throw error;
    }

    // out of the worker's try: an output that can't be saved isn't the worker's failure, and isn't worth a second call
    // to the model before trying to save again
    const results = work.result ? (Array.isArray(work.result) ? work.result : [work.result]) : [];
    await this.settleJobInsisting(job.key, {
      status: AIJobStatus.DONE,
      output: work.output,
      durationMs: Date.now() - startedAt,
      ...this.jobFieldsOf(results),
      ...(work.promptVersion ? { promptVersion: work.promptVersion } : {})
    });
    this.metrics.addMetric('JobsDone', MetricUnit.Count, 1);
    this.metrics.publishStoredMetrics();
  }

  /**
   * What a job keeps of the calls it made: the usage, the model, the prompt's version and, at the `trace` log level,
   * the trace.
   */
  protected jobFieldsOf(results: AIPartialResult[]): Partial<AIJob> {
    if (!results.length) return {};
    return {
      model: results[results.length - 1].model,
      promptVersion: results.find(r => r.promptVersion)?.promptVersion,
      usage: results.reduce((sum, r) => sum.add(r.usage), new AIUsage()),
      trace: this.config.logLevel === 'trace' ? this.mergeTraces(results) : undefined
    };
  }

  /**
   * Stop waiting for a worker shortly before the function's timeout.
   */
  protected async withinTheTimeLeft<T>(
    work: Promise<T>,
    context?: { getRemainingTimeInMillis: () => number }
  ): Promise<T> {
    if (!context) return work;
    // the work goes on after the race is lost: its late failure must not surface as an unhandled rejection
    work.catch((): void => undefined);
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_resolve, reject) => {
      const msLeft = Math.max(context.getRemainingTimeInMillis() - TIMEOUT_MARGIN_MS, 0);
      timer = setTimeout(() => reject(new AIError('TIMEOUT', 'The job ran out of time')), msLeft);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Make a failed job visible again in a few seconds, instead of after the queue's visibility timeout: whoever waits for
   * it gets its next attempt while still waiting. Best effort.
   */
  protected async retrySoon(record: SQSRecord): Promise<void> {
    if (!this.config.queueUrl) return;
    try {
      await this.sqs.send(
        new AWSSQS.ChangeMessageVisibilityCommand({
          QueueUrl: this.config.queueUrl,
          ReceiptHandle: record.receiptHandle,
          VisibilityTimeout: RETRY_DELAY_SECONDS
        })
      );
    } catch (error: any) {
      this.logger.warn('AI job not made visible sooner', error, { feature: this.feature });
    }
  }

  protected mergeTraces(results: AIPartialResult[]): AITrace {
    const joined = (texts: string[]): string | undefined => texts.filter(Boolean).join('\n---\n') || undefined;
    return new AITrace({
      system: joined(results.map(r => r.trace?.system)),
      prompt: joined(results.map(r => r.trace?.prompt)),
      documents: results.flatMap(r => r.trace?.documents ?? []),
      schema:
        results
          .map(r => r.trace?.schema)
          .filter(Boolean)
          .join(', ') || undefined,
      problems: results.flatMap(r => r.trace?.problems ?? []),
      refusedOutput: results.map(r => r.trace?.refusedOutput).find(x => x !== undefined && x !== null)
    });
  }

  protected async settleJob(key: string, fields: Partial<AIJob>): Promise<void> {
    const values: Record<string, any> = { ':completedAt': nowISOString() };
    const names: Record<string, string> = {};
    const sets = ['completedAt = :completedAt'];
    Object.entries(fields).forEach(([k, v]) => {
      if (v === undefined) return;
      sets.push(`#${k} = :${k}`);
      names[`#${k}`] = k;
      values[`:${k}`] = v;
    });
    await this.ddb.update({
      TableName: this.jobsTable,
      Key: { feature: this.feature, key },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values
    });
  }
  /**
   * Settle a job whose work is done and paid, trying the write again before giving the job back to the queue.
   */
  protected async settleJobInsisting(key: string, fields: Partial<AIJob>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.settleJob(key, fields);
      } catch (error: any) {
        if (attempt >= 3) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt * 200));
      }
    }
  }

  protected async updateJob(key: string, updateExpression: string, values: Record<string, any>): Promise<void> {
    await this.ddb.update({
      TableName: this.jobsTable,
      Key: { feature: this.feature, key },
      UpdateExpression: updateExpression,
      ExpressionAttributeValues: values
    });
  }
}

/**
 * Check a value against a JSON schema, for what the shape of a model's answer needs: `type`, `required`, `properties`,
 * `additionalProperties: false`, `items`, `enum`, `const`. The other keywords are ignored. The problems name the paths
 * and what was expected, never the values found.
 */
const checkAgainstSchema = (value: any, schema: any, path = 'result', problems: string[] = []): string[] => {
  const MAX_PROBLEMS = 20;
  if (!schema || typeof schema !== 'object' || problems.length >= MAX_PROBLEMS) return problems;
  if (schema.const !== undefined && value !== schema.const) problems.push(`${path}: not the value required`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    problems.push(`${path}: not one of the values allowed`);
  const types: string[] = schema.type === undefined ? [] : [].concat(schema.type);
  if (types.length && !types.some(type => isOfJSONType(value, type))) {
    problems.push(`${path}: expected ${types.join(' or ')}`);
    return problems;
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((item, i) => checkAgainstSchema(item, schema.items, `${path}[${i}]`, problems));
  } else if (value !== null && typeof value === 'object') {
    const properties: Record<string, any> = schema.properties ?? {};
    (schema.required ?? []).forEach((key: string) => {
      if (value[key] === undefined) problems.push(`${path}.${key}: missing`);
    });
    Object.keys(value).forEach(key => {
      if (key in properties) checkAgainstSchema(value[key], properties[key], `${path}.${key}`, problems);
      else if (schema.additionalProperties === false) problems.push(`${path}.${key}: not expected`);
    });
  }
  return problems.slice(0, MAX_PROBLEMS);
};
const isOfJSONType = (value: any, type: string): boolean => {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    default:
      return typeof value === type;
  }
};

/**
 * The size in pixels of a JPEG, from its frame header; `undefined` if it has none where expected.
 */
const jpegSize = (bytes: Uint8Array): { width: number; height: number } | undefined => {
  let offset = 2;
  while (offset + 9 < bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrameHeader)
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8]
      };
    offset += 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
  }
  return undefined;
};
