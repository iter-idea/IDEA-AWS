import { randomBytes, randomInt } from 'crypto';
import * as CognitoIP from '@aws-sdk/client-cognito-identity-provider';
import { CognitoUser, isEmpty } from 'idea-toolbox';

/**
 * A wrapper for AWS Cognito.
 *
 * IDEA's user pools sign in by email: the methods find a local account by its email, which Cognito accepts in place of
 * its own username (a UUID, equal to the `sub`). A local account linked to an external provider (SAML, OIDC) stays
 * local, found by its email. A federated account, born from a sign-in through a provider with no account linked, has
 * the email the provider sent, if any, but isn't found by it: it answers only to `<provider>_<id>`
 * (`federatedUsername`). The methods that take every name Cognito knows an account by (the email of a local one, its
 * `sub`, the `federatedUsername` of a federated one) call it `username`.
 */
export class Cognito {
  client: CognitoIP.CognitoIdentityProviderClient;

  constructor(options: { region?: string } = {}) {
    this.client = new CognitoIP.CognitoIdentityProviderClient({ region: options.region });
  }

  /**
   * Change the region in which to find the user pool.
   * Default: the runner's (e.g. Lambda function) region.
   */
  setRegion(region: string): void {
    // there is no quick way to change the region without re-creating the object
    this.client = new CognitoIP.CognitoIdentityProviderClient({ region });
  }

  /**
   * Get the attributes of the user, from the authorizer claims.
   * @param claims authorizer claims
   * @return user's data
   * @deprecated use idea-toolbox's CognitoUser instead
   */
  getUserByClaims(claims: Record<string, any>): CognitoUserGeneric {
    if (!claims) return null;
    const user: Record<string, any> = {};
    // add any additional cognito attribute available in cognito
    for (const p in claims) if (p.startsWith('cognito:')) user[p.slice(8)] = claims[p];
    // map the important attributes with reserved names
    user.userId = claims.sub;
    user.email = claims.email;
    return user as CognitoUserGeneric;
  }

  /**
   * Map the complex structure returned by Cognito for a user's attributes in a simple key-value object.
   */
  private mapCognitoUserAttributesAsPlainObject(user: Record<string, any>): CognitoUserGeneric {
    const userAttributes: Record<string, any> = {};
    (user.Attributes ?? user.UserAttributes ?? []).forEach((a: any): void => (userAttributes[a.Name] = a.Value));

    if (!userAttributes.userId) userAttributes.userId = userAttributes.sub;
    if (this.isNamedAfterItsIdentity(user.Username, userAttributes.identities))
      userAttributes.federatedUsername = user.Username;
    userAttributes.disabled = !user.Enabled;
    userAttributes.status = user.UserStatus;
    if (user.UserCreateDate) userAttributes.createdAt = new Date(user.UserCreateDate).toISOString();
    if (user.UserLastModifiedDate) userAttributes.updatedAt = new Date(user.UserLastModifiedDate).toISOString();
    return userAttributes as CognitoUserGeneric;
  }
  /**
   * Whether an account is named `<provider>_<id>` after one of its identities: a federated account, whatever its status
   * (e.g. `CONFIRMED` once given a password). A linked local account keeps its own name.
   */
  private isNamedAfterItsIdentity(username: string, identities: string): boolean {
    if (!username || !identities) return false;
    try {
      return (JSON.parse(identities) as { providerName: string; userId: string }[]).some(
        identity => `${identity.providerName}_${identity.userId}`.toLowerCase() === username.toLowerCase()
      );
    } catch (_) {
      return false;
    }
  }

  //
  // ADMIN
  //

  /**
   * The local account that signs in with an email, with its attributes. A federated account with the same email isn't
   * found: `listUsersByEmail` lists it.
   */
  async getUserByEmail(email: string, userPoolId: string): Promise<CognitoUserGeneric> {
    const command = new CognitoIP.AdminGetUserCommand({ UserPoolId: userPoolId, Username: email });
    try {
      const user = await this.client.send(command);
      return this.mapCognitoUserAttributesAsPlainObject(user);
    } catch (error) {
      if ((error as Error).name === 'UserNotFoundException') throw new Error('User not found');
      throw error;
    }
  }

  /**
   * Identify a user by its userId (sub), returning its attributes.
   */
  async getUserBySub(sub: string, userPoolId: string): Promise<CognitoUserGeneric> {
    // as of today, there is no a direct way to find a user by its sub: we need to run a query against the users base
    const command = new CognitoIP.ListUsersCommand({ UserPoolId: userPoolId, Filter: `sub = "${sub}"`, Limit: 1 });
    const { Users } = await this.client.send(command);
    if (Users.length < 1) throw new Error('User not found');
    return this.mapCognitoUserAttributesAsPlainObject(Users[0]);
  }

  /**
   * Every account with an email: the local one that signs in with it, and the federated ones whose provider sent it.
   * The listing is eventually consistent: an account just created may be missing, one just deleted still listed;
   * `getUserByEmail` tells for sure whether the local one exists.
   */
  async listUsersByEmail(email: string, userPoolId: string): Promise<CognitoUserGeneric[]> {
    if (isEmpty(email, 'email')) throw new Error('Invalid email');

    const users: CognitoUserGeneric[] = [];
    let pagination: string;
    do {
      const params: CognitoIP.ListUsersCommandInput = {
        UserPoolId: userPoolId,
        Filter: `email = "${email.replace(/["\\]/g, '\\$&')}"`,
        PaginationToken: pagination
      };
      const { Users, PaginationToken } = await this.client.send(new CognitoIP.ListUsersCommand(params));
      users.push(...(Users ?? []).map(u => this.mapCognitoUserAttributesAsPlainObject(u)));
      pagination = PaginationToken;
    } while (pagination);
    return users;
  }

  /**
   * Get the list of groups of a user by its email address.
   */
  async getUserGroupsByEmail(email: string, userPoolId: string): Promise<string[]> {
    const command = new CognitoIP.AdminListGroupsForUserCommand({ UserPoolId: userPoolId, Username: email });
    const { Groups } = await this.client.send(command);
    return Groups.map(x => x.GroupName);
  }

  /**
   * List all the users of the pool.
   */
  async listUsers(
    userPoolId: string,
    options: { pagination?: string; users: CognitoUser[] } = { users: [] }
  ): Promise<CognitoUser[]> {
    const params: CognitoIP.ListUsersCommandInput = { UserPoolId: userPoolId };
    if (options.pagination) params.PaginationToken = options.pagination;

    const { Users, PaginationToken: pagination } = await this.client.send(new CognitoIP.ListUsersCommand(params));

    const users = options.users.concat(Users.map(u => new CognitoUser(this.mapCognitoUserAttributesAsPlainObject(u))));

    if (pagination) return await this.listUsers(userPoolId, { pagination, users });
    else return users;
  }
  /**
   * List all the users of the pool with what Cognito knows of their accounts, besides their attributes: the status
   * (e.g. `FORCE_CHANGE_PASSWORD` until the first sign-in), whether they're disabled, when they were created and last
   * changed. `listUsers` gives idea-toolbox's `CognitoUser`, which keeps none of these.
   */
  async listUsersWithStatus(userPoolId: string): Promise<CognitoUserGeneric[]> {
    const users: CognitoUserGeneric[] = [];
    let pagination: string;
    do {
      const params: CognitoIP.ListUsersCommandInput = { UserPoolId: userPoolId, PaginationToken: pagination };
      const { Users, PaginationToken } = await this.client.send(new CognitoIP.ListUsersCommand(params));
      users.push(...(Users ?? []).map(u => this.mapCognitoUserAttributesAsPlainObject(u)));
      pagination = PaginationToken;
    } while (pagination);
    return users;
  }
  /**
   * List all the users of the pool, including the information about the groups they're in.
   * Note: it's slower than the alternative `listUsers`: use it only when needed.
   */
  async listUsersWithGroupsDetail(cognitoUserPoolId: string): Promise<CognitoUser[]> {
    const [users, groups] = await Promise.all([this.listUsers(cognitoUserPoolId), this.listGroups(cognitoUserPoolId)]);

    await Promise.all(
      groups.map(async group => {
        const usersOfGroup = await this.listUsersInGroup(group.name, cognitoUserPoolId);
        usersOfGroup.forEach(userInGroup => {
          const userAlreadyInOutputList = users.find(u => u.userId === userInGroup.userId);
          if (userAlreadyInOutputList) userAlreadyInOutputList.groups.push(group.name);
        });
      })
    );

    return users;
  }

  /**
   * Create a new user (by its email) in the pool specified.
   * @return userId of the new user
   */
  async createUser(
    cognitoUserOrEmail: CognitoUser | string,
    userPoolId: string,
    options: CreateUserOptions = {}
  ): Promise<string> {
    const email =
      typeof cognitoUserOrEmail === 'string'
        ? (cognitoUserOrEmail as string)
        : (cognitoUserOrEmail as CognitoUser).email;

    if (isEmpty(email, 'email')) throw new Error('INVALID_EMAIL');

    const UserAttributes = [
      { Name: 'email', Value: email },
      { Name: 'email_verified', Value: 'true' }
    ];

    if (typeof cognitoUserOrEmail === 'object') {
      const user = cognitoUserOrEmail as CognitoUser;

      UserAttributes.push({ Name: 'name', Value: user.name });
      UserAttributes.push({ Name: 'picture', Value: user.picture || '' });

      Object.keys(user.attributes).forEach(a =>
        UserAttributes.push({ Name: 'custom:'.concat(a), Value: String(user.attributes[a]) })
      );
    }

    const params: CognitoIP.AdminCreateUserCommandInput = { UserPoolId: userPoolId, Username: email, UserAttributes };
    if (options.skipNotification) params.MessageAction = 'SUPPRESS';
    if (options.temporaryPassword) params.TemporaryPassword = options.temporaryPassword;
    if (options.deliveryMediums) params.DesiredDeliveryMediums = options.deliveryMediums;

    const { User } = await this.client.send(new CognitoIP.AdminCreateUserCommand(params));

    const userId = this.mapCognitoUserAttributesAsPlainObject(User).sub;

    if (!userId) throw new Error('Creation failed');
    return userId as string;
  }

  /**
   * Resend the password to a user who never logged in.
   * @return the user, whose `updatedAt` is the time of the new invitation
   */
  async resendPassword(
    email: string,
    userPoolId: string,
    options: CreateUserOptions = {}
  ): Promise<CognitoUserGeneric> {
    if (isEmpty(email, 'email')) throw new Error('Invalid email');

    const params: CognitoIP.AdminCreateUserCommandInput = {
      UserPoolId: userPoolId,
      Username: email,
      MessageAction: 'RESEND'
    };
    if (options.temporaryPassword) params.TemporaryPassword = options.temporaryPassword;
    if (options.deliveryMediums) params.DesiredDeliveryMediums = options.deliveryMediums;

    const { User } = await this.client.send(new CognitoIP.AdminCreateUserCommand(params));
    return this.mapCognitoUserAttributesAsPlainObject(User);
  }

  /**
   * Set a new password for a specific user identified by its email (admin-only).
   * If not specified, the password is generated randomly, and the user must change it at the first login.
   */
  async setPassword(
    email: string,
    userPoolId: string,
    options: { password?: string; permanent?: boolean } = {}
  ): Promise<void> {
    if (isEmpty(email, 'email')) throw new Error('Invalid email');

    const RANDOM_PASSWORD_LENGTH = 8;
    const password =
      options.password ??
      Math.random()
        .toString(36)
        .slice(2, 2 + RANDOM_PASSWORD_LENGTH);

    const params: CognitoIP.AdminSetUserPasswordCommandInput = {
      UserPoolId: userPoolId,
      Username: email,
      Password: password,
      Permanent: options.permanent
    };

    await this.client.send(new CognitoIP.AdminSetUserPasswordCommand(params));
  }

  /**
   * Prepare the local account of an email for "I forgot my password", from the public action that the sign-in pages of
   * `@idea-ionic/auth` call before asking Cognito for the code (`preparePasswordResetPath`).
   * An account never activated (`FORCE_CHANGE_PASSWORD`: the temporary password it was created with never replaced,
   * even once expired) can't receive the code, and Cognito doesn't say so: with `PreventUserExistenceErrors` on, it
   * pretends to send it. If such an account is enabled, has a verified email and isn't linked to an external provider,
   * it gets a random permanent password that nobody knows: it becomes `CONFIRMED`, the code can leave, and its owner
   * chooses their own password. Its temporary password stops working even if still valid: whoever knows the email can
   * void it, the price of a public action. Any other account is left as it is.
   * @return what was found and done: for the logs, and for the action's answer only where the app accepts to tell
   * whether an email has an account (`NOT_FOUND`, `DISABLED`)
   */
  async preparePasswordReset(email: string, userPoolId: string): Promise<PasswordResetPreparation> {
    if (isEmpty(email, 'email')) throw new Error('Invalid email');

    let user: CognitoUserGeneric;
    try {
      user = await this.getUserByEmail(email, userPoolId);
    } catch (error) {
      if ((error as Error).message === 'User not found') return 'NOT_FOUND';
      throw error;
    }

    if (user.disabled) return 'DISABLED';
    if (user.status !== 'FORCE_CHANGE_PASSWORD') return 'READY';
    // it signs in through its provider: a password of its own would let it in past the provider's rules
    if (this.hasExternalIdentities(user.identities as string)) return 'EXTERNAL_PROVIDER';
    // without a verified email the code can't leave anyway: the temporary password would be lost for nothing
    if (user.email_verified !== 'true') return 'EMAIL_NOT_VERIFIED';

    // by the account just read, not by the email: by now it could name another account
    const command = new CognitoIP.AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: user.userId,
      Password: this.generatePasswordNobodyKnows(),
      Permanent: true
    });
    await this.client.send(command);
    return 'PREPARED';
  }
  /**
   * Whether an account is linked to identities of external providers (`identities`: Cognito's JSON list of them).
   */
  private hasExternalIdentities(identities: string): boolean {
    if (!identities) return false;
    try {
      const list = JSON.parse(identities);
      return !Array.isArray(list) || list.length > 0;
    } catch (_) {
      // unreadable: a code never sent is better than a password given to an account of an external provider
      return true;
    }
  }
  /**
   * A password that nobody is meant to know nor type, valid under any password policy of a user pool: longer than the
   * longest minimum length a policy can ask for (99 characters), with every class of characters a policy can require.
   */
  private generatePasswordNobodyKnows(): string {
    const pick = (chars: string): string => chars[randomInt(chars.length)];
    return (
      randomBytes(72).toString('base64url') +
      pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ') +
      pick('abcdefghijklmnopqrstuvwxyz') +
      pick('0123456789') +
      pick('!@#$%^&*()-_=+')
    );
  }

  /**
   * Delete an account: a local one by its email or its `sub`, a federated one by its `federatedUsername`.
   */
  async deleteUser(username: string, userPoolId: string): Promise<void> {
    if (isEmpty(username, 'string')) throw new Error('Invalid username');

    const command = new CognitoIP.AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username });
    await this.client.send(command);
  }

  /**
   * Link the local account that signs in with an email to a person's identity in an external provider of the pool:
   * their sign-ins through the provider then sign in that account. Whoever presents that identity gets the account:
   * link only on a provider, and on an attribute, that the person can't set by themselves. A federated account that
   * holds the identity already must be deleted first.
   */
  async linkProviderForUser(email: string, userPoolId: string, identity: ExternalIdentity): Promise<void> {
    if (isEmpty(email, 'email')) throw new Error('Invalid email');

    // the link names the account by Cognito's own username, not by the email
    const username = await this.getUsernameOf(email, userPoolId);
    const command = new CognitoIP.AdminLinkProviderForUserCommand({
      UserPoolId: userPoolId,
      DestinationUser: { ProviderName: 'Cognito', ProviderAttributeValue: username },
      SourceUser: {
        ProviderName: identity.providerName,
        ProviderAttributeName: identity.attributeName,
        ProviderAttributeValue: identity.attributeValue
      }
    });
    await this.client.send(command);
  }
  /**
   * Cognito's own username of an account, by any name it's known by.
   */
  private async getUsernameOf(username: string, userPoolId: string): Promise<string> {
    const command = new CognitoIP.AdminGetUserCommand({ UserPoolId: userPoolId, Username: username });
    try {
      return (await this.client.send(command)).Username;
    } catch (error) {
      if ((error as Error).name === 'UserNotFoundException') throw new Error('User not found');
      throw error;
    }
  }

  //
  // USER
  //

  /**
   * Sign in a user of a specific pool through username and password.
   */
  async signIn(
    email: string,
    password: string,
    userPoolId: string,
    userPoolClientId: string
  ): Promise<CognitoIP.AuthenticationResultType> {
    const command = new CognitoIP.AdminInitiateAuthCommand({
      UserPoolId: userPoolId,
      ClientId: userPoolClientId,
      AuthFlow: 'ADMIN_NO_SRP_AUTH',
      AuthParameters: { USERNAME: email, PASSWORD: password }
    });
    const { AuthenticationResult } = await this.client.send(command);

    if (!AuthenticationResult) throw new Error('Sign-in failed');
    return AuthenticationResult;
  }

  /**
   * Given a username and a refresh token (and pool data), refresh the session and return the new tokens.
   */
  async refreshSession(
    email: string,
    refreshToken: string,
    userPoolId: string,
    userPoolClientId: string
  ): Promise<CognitoIP.AuthenticationResultType> {
    const command = new CognitoIP.AdminInitiateAuthCommand({
      UserPoolId: userPoolId,
      ClientId: userPoolClientId,
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { USERNAME: email, REFRESH_TOKEN: refreshToken }
    });
    const { AuthenticationResult } = await this.client.send(command);

    if (!AuthenticationResult) throw new Error('Refresh failed');
    return AuthenticationResult;
  }

  /**
   * Change the email of an account, marked as verified: a local one by its email or its `sub`, a federated one by its
   * `federatedUsername`. With `globalSignOut`, the account is signed out of every device too.
   */
  async updateEmail(username: string, newEmail: string, userPoolId: string, globalSignOut = false): Promise<void> {
    if (isEmpty(newEmail, 'email')) throw new Error('Invalid new email');

    // the old email names the account no more, and the new one may name another account, or none
    const accountUsername = globalSignOut ? await this.getUsernameOf(username, userPoolId) : null;

    const command = new CognitoIP.AdminUpdateUserAttributesCommand({
      UserPoolId: userPoolId,
      Username: username,
      UserAttributes: [
        { Name: 'email', Value: newEmail },
        { Name: 'email_verified', Value: 'true' }
      ]
    });
    await this.client.send(command);

    if (globalSignOut) await this.globalSignOut(accountUsername, userPoolId);
  }
  /**
   * Mark as verified (or not, with `unverify`) the email of the local account that signs in with it.
   */
  async verifyEmail(email: string, userPoolId: string, unverify = false): Promise<void> {
    const command = new CognitoIP.AdminUpdateUserAttributesCommand({
      UserPoolId: userPoolId,
      Username: email,
      UserAttributes: [{ Name: 'email_verified', Value: unverify ? 'false' : 'true' }]
    });
    await this.client.send(command);
  }

  /**
   * Change the password to sign in for a user.
   */
  async updatePassword(
    email: string,
    oldPassword: string,
    newPassword: string,
    userPoolId: string,
    userPoolClientId: string
  ): Promise<void> {
    if (newPassword.length < 8) throw new Error('Invalid new password');

    const tokensForPasswordChange = await this.signIn(email, oldPassword, userPoolId, userPoolClientId);

    const command = new CognitoIP.ChangePasswordCommand({
      AccessToken: tokensForPasswordChange.AccessToken,
      PreviousPassword: oldPassword,
      ProposedPassword: newPassword
    });
    await this.client.send(command);
  }

  /**
   * Send to a user the instructions to change the password.
   */
  async forgotPassword(email: string, userPoolClientId: string): Promise<CognitoIP.CodeDeliveryDetailsType> {
    const command = new CognitoIP.ForgotPasswordCommand({ Username: email, ClientId: userPoolClientId });
    const { CodeDeliveryDetails } = await this.client.send(command);
    return CodeDeliveryDetails;
  }
  /**
   * Complete the flow of a password forgot.
   */
  async confirmForgotPassword(
    email: string,
    newPassword: string,
    confirmationCode: string,
    userPoolClientId: string
  ): Promise<void> {
    const command = new CognitoIP.ConfirmForgotPasswordCommand({
      ClientId: userPoolClientId,
      Username: email,
      ConfirmationCode: confirmationCode,
      Password: newPassword
    });
    await this.client.send(command);
  }

  /**
   * Update a (Cognito)User's attributes, excluding the attributes that require specific methods.
   */
  async updateUser(user: CognitoUser, userPoolId: string): Promise<void> {
    const UserAttributes = [
      { Name: 'name', Value: user.name },
      { Name: 'picture', Value: user.picture ?? '' }
    ];

    Object.keys(user.attributes).forEach(customAttribute =>
      UserAttributes.push({
        Name: 'custom:'.concat(customAttribute),
        Value: String(user.attributes[customAttribute])
      })
    );

    const command = new CognitoIP.AdminUpdateUserAttributesCommand({
      UserPoolId: userPoolId,
      Username: user.email,
      UserAttributes
    });
    await this.client.send(command);
  }

  /**
   * Disable an account: a local one by its email or its `sub`, a federated one by its `federatedUsername`.
   */
  async disableUser(username: string, userPoolId: string): Promise<void> {
    const command = new CognitoIP.AdminDisableUserCommand({ UserPoolId: userPoolId, Username: username });
    await this.client.send(command);
  }
  /**
   * Enable an account: a local one by its email or its `sub`, a federated one by its `federatedUsername`.
   */
  async enableUser(username: string, userPoolId: string): Promise<void> {
    const command = new CognitoIP.AdminEnableUserCommand({ UserPoolId: userPoolId, Username: username });
    await this.client.send(command);
  }

  /**
   * Sign out an account from all devices: a local one by its email or its `sub`, a federated one by its
   * `federatedUsername`.
   */
  async globalSignOut(username: string, userPoolId: string): Promise<void> {
    const command = new CognitoIP.AdminUserGlobalSignOutCommand({ Username: username, UserPoolId: userPoolId });
    await this.client.send(command);
  }

  /**
   * Confirm and conclude a registration, usign a confirmation code.
   */
  async confirmSignUp(email: string, confirmationCode: string, userPoolClientId: string): Promise<void> {
    if (!email) throw new Error('Invalid email');
    if (!confirmationCode) throw new Error('Invalid confirmation code');
    if (!userPoolClientId) throw new Error('Invalid client ID');

    const command = new CognitoIP.ConfirmSignUpCommand({
      Username: email,
      ConfirmationCode: confirmationCode,
      ClientId: userPoolClientId
    });
    await this.client.send(command);
  }

  /**
   * List the groups of the user pool.
   */
  async listGroups(
    userPoolId: string,
    options: { pagination?: string; groups: CognitoGroup[] } = { groups: [] }
  ): Promise<CognitoGroup[]> {
    const params: CognitoIP.ListGroupsRequest = { UserPoolId: userPoolId };
    if (options.pagination) params.NextToken = options.pagination;

    const res = await this.client.send(new CognitoIP.ListGroupsCommand(params));

    const pagination = res.NextToken;
    const groups = options.groups.concat(
      res.Groups.map(g => ({ name: g.GroupName, description: g.Description } as CognitoGroup))
    );

    if (pagination) return await this.listGroups(userPoolId, { pagination, groups });
    else return groups;
  }
  /**
   * Create a new group in the user pool.
   */
  async createGroup(groupName: string, userPoolId: string): Promise<void> {
    const command = new CognitoIP.CreateGroupCommand({ GroupName: groupName, UserPoolId: userPoolId });
    await this.client.send(command);
  }
  /**
   * Delete a group from the user pool.
   */
  async deleteGroup(groupName: string, userPoolId: string): Promise<void> {
    const command = new CognitoIP.DeleteGroupCommand({ GroupName: groupName, UserPoolId: userPoolId });
    await this.client.send(command);
  }

  /**
   * List the users part of a group in the user pool.
   */
  async listUsersInGroup(
    group: string,
    userPoolId: string,
    options: { pagination?: string; users: CognitoUser[] } = { users: [] }
  ): Promise<CognitoUser[]> {
    const params: CognitoIP.ListUsersInGroupRequest = {
      UserPoolId: userPoolId,
      GroupName: group
    };
    if (options.pagination) params.NextToken = options.pagination;

    const res = await this.client.send(new CognitoIP.ListUsersInGroupCommand(params));

    const pagination = res.NextToken;
    const users = options.users.concat(
      res.Users.map(u => new CognitoUser(this.mapCognitoUserAttributesAsPlainObject(u)))
    );

    if (pagination) return await this.listUsersInGroup(group, userPoolId, { pagination, users });
    else return users;
  }
  /**
   * Add a user (by email) to a group in the user pool.
   */
  async addUserToGroup(email: string, group: string, userPoolId: string): Promise<void> {
    const user = new CognitoUser(await this.getUserByEmail(email, userPoolId));

    const command = new CognitoIP.AdminAddUserToGroupCommand({
      UserPoolId: userPoolId,
      GroupName: group,
      Username: user.userId
    });
    await this.client.send(command);
  }
  /**
   * Remove a user (by email) from a group in the user pool.
   */
  async removeUserFromGroup(email: string, group: string, userPoolId: string): Promise<void> {
    const user = new CognitoUser(await this.getUserByEmail(email, userPoolId));

    const command = new CognitoIP.AdminRemoveUserFromGroupCommand({
      UserPoolId: userPoolId,
      GroupName: group,
      Username: user.userId
    });
    await this.client.send(command);
  }
}

/**
 * The attributes of a generic Cognito user of which we don't know the custom attributes.
 */
export interface CognitoUserGeneric {
  /**
   * The user id (sub).
   */
  userId: string;
  /**
   * The email: what a local account signs in with, and the name the methods find it by. A federated account has the
   * one its provider sent, if any, but isn't found by it.
   */
  email: string;
  /**
   * Only for a federated account: the only name it answers to, `<provider>_<id>`. Not available when the user comes
   * from the authorizer claims.
   */
  federatedUsername?: string;
  /**
   * Whether the user has been disabled.
   */
  disabled: boolean;
  /**
   * The status of the account: e.g. `FORCE_CHANGE_PASSWORD` until the first sign-in replaces the temporary password.
   * Not available when the user comes from the authorizer claims.
   */
  status?: CognitoIP.UserStatusType;
  /**
   * When the account was created (ISO date-time). Not available when the user comes from the authorizer claims.
   */
  createdAt?: string;
  /**
   * When the account last changed, e.g. its temporary password sent again (ISO date-time). Not available when the
   * user comes from the authorizer claims.
   */
  updatedAt?: string;
  /**
   * Cognito can have custom attributes.
   */
  [attribute: string]: string | number | boolean;
}

/**
 * What `preparePasswordReset` found, and did, for an email:
 * - `NOT_FOUND`: no local account signs in with it;
 * - `DISABLED`: its account is disabled, and gets no code;
 * - `PREPARED`: its account, never activated, got a password that nobody knows: the code can leave now;
 * - `EXTERNAL_PROVIDER`: its account, never activated, is linked to an external provider, through which it signs in;
 * - `EMAIL_NOT_VERIFIED`: its account, never activated, has no verified email: no code could leave;
 * - `READY`: its account isn't one never activated: there was nothing to prepare.
 */
export type PasswordResetPreparation =
  'NOT_FOUND' | 'DISABLED' | 'PREPARED' | 'EXTERNAL_PROVIDER' | 'EMAIL_NOT_VERIFIED' | 'READY';

/**
 * Options when creating a new user.
 */
export interface CreateUserOptions {
  /**
   * Uf true, don't send the default Cognito email notification
   */
  skipNotification?: boolean;
  /**
   * If null, randomly generated
   */
  temporaryPassword?: string;
  /**
   * How the invitation with the temporary password is sent, e.g. `['EMAIL']`: Cognito's default is a text message.
   */
  deliveryMediums?: CognitoIP.DeliveryMediumType[];
}

/**
 * A person's identity in an external provider of a user pool: the attribute, and its value, by which a link recognizes
 * them when they sign in.
 */
export interface ExternalIdentity {
  /**
   * The name of the provider in the user pool.
   */
  providerName: string;
  /**
   * `Cognito_Subject` (the person's ID in the provider: the only choice for a social provider), or, for SAML and OIDC,
   * the user pool attribute a claim of the provider is mapped to (e.g. `email`).
   */
  attributeName: string;
  /**
   * The value of the attribute for the person.
   */
  attributeValue: string;
}

/**
 * The attributes of a Cognito group.
 */
export interface CognitoGroup {
  /**
   * The name (and id) of the group.
   */
  name: string;
  /**
   * The description of the group.
   */
  description: string;
}
