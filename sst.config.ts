/// <reference path="./.sst/platform/config.d.ts" />

/**
 * Smart Club Platform — multi-tenant SaaS infrastructure (af-south-1).
 *
 * One shared stack serves every union (tenant): one DynamoDB table (tenant-scoped
 * keys), one Cognito pool (passwordless email OTP + a PreTokenGeneration trigger that
 * stamps a `memberships` claim), one Hono API on Lambda, and the existing StaticSite.
 *
 * See docs/architecture/ for the decisions behind this shape.
 */
export default $config({
  app(input) {
    return {
      name: 'dolphins-smart-club',
      removal: input?.stage === 'prod' ? 'retain' : 'remove',
      protect: input?.stage === 'prod',
      home: 'aws',
      providers: {
        // af-south-1 (Cape Town) for South African data residency (POPIA).
        aws: { region: 'af-south-1', profile: 'medicoach' },
      },
    };
  },

  async run() {
    // Every Lambda runs on Node 22. SST still defaults to nodejs20.x, and AWS SDK v3
    // releases from January 2027 require Node >= 22. A function can still override this.
    $transform(sst.aws.Function, (args) => {
      args.runtime ??= 'nodejs22.x';
    });

    // ── Prod custom domains ──
    // medicoach.co.za is on external DNS (no Route53 zone), so SST uses dns:false +
    // pre-issued ACM certs; the apex/api/www CNAMEs are created manually after deploy.
    // The vanity-domain registry (hosts, cert ARNs, onboarding sequence) lives in
    // infra/tenants.ts — dynamic import because SST forbids top-level imports here.
    const isProd = $app.stage === 'prod';
    const {
      WEB_CERT_ARN,
      API_CERT_ARN,
      SHARED_API_CERT_ARN,
      SHARED_API_HOST,
      WILDCARD_WEB_ALIAS,
      WILDCARD_WEB_SUFFIX,
      WEB_CNAME_TARGET,
      VANITY,
      hostTenantMap,
      allowedOrigins,
      apiHostMap,
      webOriginMap,
    } = await import('./infra/tenants');
    // CSP / HSTS / framing for the SPA and the API Gateway's CORS config (Task 6.2, ADR 0029).
    const {
      CSP_ENFORCE,
      HSTS_MAX_AGE_SECONDS,
      API_GATEWAY_CORS,
      cspHeaderName,
      inlineScriptHashes,
      sentryCspReportUri,
      spaApiOrigins,
      spaCsp,
    } = await import('./infra/security-headers');
    // First enabled entry is the PRIMARY tenant: it takes SST's built-in `domain:`
    // slot on the StaticSite and the ApiGatewayV2; the rest ride as CloudFront
    // aliases and raw API GW domain mappings (below).
    const enabledVanity = VANITY.filter((v) => v.enabled);
    const [primaryVanity, ...extraVanity] = enabledVanity;
    if (isProd && !primaryVanity) {
      throw new Error('infra/tenants.ts: prod requires at least one enabled VANITY entry');
    }
    // The PRIMARY entry feeds SST's ApiGatewayV2 `domain:` slot (and api.url →
    // VITE_API_URL, the SPA's last-resort API base). It MUST have its own apiHost —
    // without one, api.url would fall to the raw execute-api host, which resolveTenant()
    // deliberately nulls. Fail loudly rather than ship a broken fallback.
    if (isProd && !primaryVanity.apiHost) {
      throw new Error('infra/tenants.ts: the primary VANITY entry must set apiHost');
    }
    // Wildcard platform (scheme 1) is ARMED once the shared API cert exists. Until then
    // the wildcard alias + shared API host aren't created, so this code can land / deploy
    // dormant ahead of the rollout. See docs/runbooks/wildcard-domain-rollout.md.
    const wildcardEnabled = isProd && SHARED_API_CERT_ARN !== '';
    // Before the wildcard is armed, a vanity tenant MUST have its own apiHost: the shared
    // API host apiHostMap() would otherwise point it at doesn't exist yet (no domain, no
    // DNS), so the tenant's SPA would ship a dead API base. Once armed, sharing is fine.
    if (isProd && !wildcardEnabled) {
      const orphan = enabledVanity.find((v) => !v.apiHost);
      if (orphan)
        throw new Error(
          `infra/tenants.ts: vanity tenant "${orphan.slug}" has no apiHost, but the wildcard ` +
            `platform is not armed (SHARED_API_CERT_ARN is empty) — set an apiHost, or arm the ` +
            `wildcard first (docs/runbooks/wildcard-domain-rollout.md)`,
        );
    }
    // Custom-domain hosts don't follow the leftmost-label tenant convention (the API
    // lives at api.<…> and the union's vanity host is "dolphinspipeline", not "dolphins"),
    // so map them explicitly. resolveTenant()/resolveTenantSlug() consult this first and
    // fall back to the leftmost label for clean per-union subdomains. See auth.ts.
    const TENANT_HOST_MAP: Record<string, string> = hostTenantMap(VANITY);

    // ── Data: single DynamoDB table, tenant-scoped keys ──
    // pk/sk primary, gsi1 for per-tenant listing & by-tenant user lookups.
    // See docs/architecture/data-model.md.
    const table = new sst.aws.Dynamo('Data', {
      fields: {
        pk: 'string',
        sk: 'string',
        gsi1pk: 'string',
        gsi1sk: 'string',
      },
      primaryIndex: { hashKey: 'pk', rangeKey: 'sk' },
      globalIndexes: {
        gsi1: { hashKey: 'gsi1pk', rangeKey: 'gsi1sk' },
      },
      // Self-expire only items that carry `expiresAt` (epoch seconds) — e.g. the INVITE#
      // idempotency markers, leases, and result-posts watches (30 days after their
      // watch window, see docs/architecture/data-model.md). Clubs/players/series
      // have no `expiresAt`, so TTL never touches them.
      ttl: 'expiresAt',
      // Security plan Task 7.2: prod refuses DeleteTable at the AWS level too (console, CLI, a
      // stray script), on top of Pulumi's `protect`. Off elsewhere so `deploy:remove` still works.
      // PITR is already on (SST's default for every Dynamo table).
      deletionProtection: isProd,
    });

    // ── Uploads: private compliance docs + registration ID documents (PII, presigned) ──
    // This bucket holds sensitive files only — compliance docs and the ID documents captured
    // at registration. Branding/tenant logos do NOT live here: those are presigned-POSTed to
    // TutorialAssets, not this bucket.
    //
    // CORS: GET (inline document rendering), PUT (signed-in presigned-PUT uploads) and POST
    // (the size-bound presigned POSTs on the public registration and document-request links).
    // The rule and its history live in infra/uploads.ts, pinned by src/uploadsBucket.test.ts:
    // every method the SPA sends to a presigned Uploads URL must be listed there.
    //
    // Versioning (security plan Task 7.2): an overwrite or delete — a bug, a stolen key, a
    // ransom-style wipe — leaves the previous version recoverable for UPLOADS_NONCURRENT_DAYS
    // (UploadsLifecycle below), and AWS Backup (prod) needs it. POPIA cost: an erased ID document
    // survives as a noncurrent version for that long. See ADR 0029 and
    // docs/runbooks/backups-and-recovery.md. Once on, versioning can only be suspended, never
    // removed.
    const { uploadsBucketCors } = await import('./infra/uploads');
    const uploads = new sst.aws.Bucket('Uploads', {
      versioning: true,
      cors: uploadsBucketCors(isProd, allowedOrigins(VANITY)),
    });

    // ── Tutorial videos: public how-to-use-the-app MP4s, served straight from S3 ──
    // Public-read bucket served over its regional HTTPS REST endpoint. No CloudFront: this
    // (shared medicoach) account is at its CloudFront cache-policy quota (20/20), and a
    // dedicated Router would need a free slot — see docs/guides/tutorial-videos.md. The
    // clips are large (≈1.2 GB across the 6 steps + a 1.17 GB full cut) and non-sensitive,
    // so they live here rather than in the web build's `public/` — no git bloat, no
    // re-upload on every web deploy. S3 serves byte-range requests so the <video> player
    // can seek, and a cross-origin <video> needs no CORS. Files are uploaded out-of-band
    // (see the runbook), NOT synced from the repo, so a deploy never purges them. Object
    // keys live under the `tutorials/` prefix, e.g. tutorials/01-creating-account.mp4.
    // CORS: presigned URLs (POST policy or PUT part uploads) are the auth, so tenant
    // web origins vary and '*' is safe here. exposeHeaders carries ETag — the browser
    // needs to read each part-PUT's ETag to assemble the CompleteMultipartUpload body.
    const tutorialAssets = new sst.aws.Bucket('TutorialAssets', {
      access: 'public',
      cors: {
        allowMethods: ['GET', 'HEAD', 'PUT', 'POST'],
        allowOrigins: ['*'],
        allowHeaders: ['*'],
        exposeHeaders: ['ETag'],
        maxAge: '1 hour',
      },
    });
    // sst.aws.Bucket has no lifecycle arg, so this rides alongside it directly. Aborts
    // (and refunds the storage for) any tutorials/ multipart upload left incomplete for
    // 3+ days — an abandoned browser tab or a failed complete-call shouldn't accumulate
    // orphaned parts forever. Scoped to tutorials/ only; branding/ uploads are always
    // single-POST and never go multipart.
    new aws.s3.BucketLifecycleConfigurationV2('TutorialAssetsLifecycle', {
      bucket: tutorialAssets.name,
      rules: [
        {
          id: 'abort-incomplete-multipart',
          status: 'Enabled',
          filter: { prefix: 'tutorials/' },
          abortIncompleteMultipartUpload: { daysAfterInitiation: 3 },
        },
      ],
    });
    // Same mechanism on Uploads, for Operator Scouting (ADR 0025): a presigned scouting CSV PUT
    // lands under the top-level `scouting-pending/<slug>/…` staging prefix, and its commit
    // copies it to `<slug>/scouting/…` and deletes it. An upload never committed (tab closed,
    // commit refused) holds player names nobody can reach, so the rule expires it after a
    // day, for every tenant at once. Scoped to that prefix only: nothing else in this bucket
    // expires (`scouting-pending` is a reserved tenant slug, so no tenant's own prefix falls
    // under it). The public link uploads' `staging/` prefix expires after 2 days the same way
    // (owner decision, Dec 2026). This is the only lifecycle configuration on Uploads; every
    // rule lives in uploadsLifecycleRules() (infra/uploads.ts, pinned by
    // src/uploadsBucket.test.ts), since the resource replaces the bucket's whole configuration.
    // Versioning is on (above), so those rules also expire the noncurrent versions a delete leaves.
    const { uploadsLifecycleRules } = await import('./infra/uploads');
    new aws.s3.BucketLifecycleConfigurationV2('UploadsLifecycle', {
      bucket: uploads.name,
      rules: uploadsLifecycleRules(),
    });

    // ── AWS Backup (prod only, security plan Task 7.2) ──
    // A daily copy of the table and the Uploads bucket into a vault of its own, kept
    // BACKUP_RETENTION_DAYS. A second line behind PITR (35 days, same table, same account) and
    // S3 versioning: a backup survives the table or the bucket being deleted. Owner decision
    // (Dec 2026, ADR 0029 decision 4): a Vault Lock in GOVERNANCE mode, 35/35 days, and a
    // cross-account copy to the dedicated backup account Medicoach shares (a no-op until
    // BACKUP_ACCOUNT_ID is filled in). Settings and rationale: infra/backups.ts. Before the first
    // prod deploy, check that the af-south-1 Backup "S3" and "DynamoDB" resource types are
    // opted in (docs/runbooks/backups-and-recovery.md).
    const { BACKUP_RETENTION_DAYS, BACKUP_VAULT_LOCK, BACKUP_ACCOUNT_ID, backupCopyAction } =
      await import('./infra/backups');
    if (isProd) {
      const backupVault = new aws.backup.Vault('BackupVault', {
        name: `smart-club-${$app.stage}`,
      });
      // Governance mode: `changeableForDays` is deliberately absent (its presence would make the
      // lock compliance mode, irreversible). A privileged role can remove the lock, which pages.
      new aws.backup.VaultLockConfiguration('BackupVaultLock', {
        backupVaultName: backupVault.name,
        minRetentionDays: BACKUP_VAULT_LOCK.minRetentionDays,
        maxRetentionDays: BACKUP_VAULT_LOCK.maxRetentionDays,
      });
      const copyAction = backupCopyAction();
      if (!copyAction) {
        console.warn(
          'AWS Backup cross-account copy is OFF: BACKUP_ACCOUNT_ID in infra/backups.ts is the placeholder (docs/runbooks/backups-and-recovery.md)',
        );
      } else {
        // The copy must leave this account: refuse the prod account's own id at deploy.
        aws.getCallerIdentityOutput().accountId.apply((own) => {
          if (own === BACKUP_ACCOUNT_ID)
            throw new Error('BACKUP_ACCOUNT_ID is the prod account itself, not the backup account');
        });
      }
      const backupRole = new aws.iam.Role('BackupRole', {
        assumeRolePolicy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'backup.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        }),
      });
      const backupPolicies = [
        'arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup',
        'arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores',
        'arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Backup',
        'arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Restore',
      ];
      backupPolicies.forEach((policyArn, i) => {
        new aws.iam.RolePolicyAttachment(`BackupRolePolicy${i}`, {
          role: backupRole.name,
          policyArn,
        });
      });
      const backupPlan = new aws.backup.Plan('BackupPlan', {
        name: `smart-club-${$app.stage}-daily`,
        rules: [
          {
            ruleName: 'daily',
            targetVaultName: backupVault.name,
            // 01:00 UTC = 03:00 SAST, outside match-day and office hours.
            schedule: 'cron(0 1 * * ? *)',
            startWindow: 60,
            completionWindow: 240,
            lifecycle: { deleteAfter: BACKUP_RETENTION_DAYS },
            ...(copyAction ? { copyActions: [copyAction] } : {}),
          },
        ],
      });
      new aws.backup.Selection('BackupSelection', {
        name: `smart-club-${$app.stage}-data`,
        planId: backupPlan.id,
        iamRoleArn: backupRole.arn,
        resources: [table.arn, uploads.arn],
      });
    }
    // Virtual-hosted-style HTTPS endpoint (af-south-1). DEFAULT_TUTORIALS builds
    // `${TUTORIALS_BASE_URL}/tutorials/<file>` from this.
    const tutorialsBaseUrl = $interpolate`https://${tutorialAssets.name}.s3.af-south-1.amazonaws.com`;

    // ── Auth: Cognito user pool with passwordless email OTP ──
    // Passwordless USER_AUTH/EMAIL_OTP requires the Essentials feature plan.
    // These args ride the underlying aws.cognito.UserPool via transform; if the
    // provider rejects userPoolTier/signInPolicy in af-south-1, fall back to
    // CUSTOM_AUTH triggers (see docs/architecture/0003 and the auth spike runbook).
    // OTP email: Cognito's default sender (no-reply@verificationemail.com, 50/day)
    // gets spam-binned by Gmail, so the pool should send via SES DEVELOPER mode.
    // That config is NOT set here: Cognito requires an af-south-1 SES identity
    // (cross-region ARNs are rejected) and this account's af-south-1 SES starts
    // sandboxed — so enable-passwordless.ts applies it once SES is ready. Deploys
    // that update the pool reset it (UpdateUserPool omits = resets); re-run the
    // script after every deploy. See docs/guides/deploy-and-spike.md step 3.
    const userPool = new sst.aws.CognitoUserPool('Auth', {
      usernames: ['email'],
      // PreTokenGeneration stamps `memberships` onto the ID token from the USER# record.
      triggers: {
        preTokenGeneration: {
          handler: 'packages/api/src/pre-token-gen.handler',
          link: [table],
          // Explicit env so repo.ts resolves the table name in the trigger
          // runtime (matches the API function — link alone wasn't enough).
          environment: { TABLE_NAME: table.name },
        },
      },
      transform: {
        userPool: (args) => {
          // Admin-create-only: no open self-signup.
          args.adminCreateUserConfig = { allowAdminCreateUserOnly: true };
          // Essentials plan (required for passwordless email OTP).
          // @ts-expect-error userPoolTier not in this provider version's types
          args.userPoolTier = 'ESSENTIALS';
          args.autoVerifiedAttributes = ['email'];
          // NOTE: EMAIL_OTP as a first auth factor (Policies.SignInPolicy
          // .AllowedFirstAuthFactors) can't be set here — it only exists in
          // pulumi-aws 7.x and SST 3.x bundles 6.x. It's enabled by the
          // post-deploy `enable-passwordless` script. See docs/architecture/0003.
        },
      },
    });

    const userPoolClient = userPool.addClient('WebClient', {
      transform: {
        client: (args) => {
          args.explicitAuthFlows = ['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'];
          args.generateSecret = false;
          // OTP sign-in session window (minutes, max 15). The default 3 min expires
          // before slow OTP email lands — "Invalid session for the user, session
          // is expired" on every code typed from a late-arriving email.
          args.authSessionValidity = 15;
        },
      },
    });

    // ── Outbound messaging secrets (onboarding invites) ──
    // Reused from the medicoach account: the verified SES identity (eu-west-1) and the
    // Meta WhatsApp Cloud API credentials. Defaulted to '' so the stack still deploys
    // before they're set — the API's notify module dry-runs while any of these is empty
    // (see packages/api/src/notify). Set real values with `sst secret set` only after
    // SES production access is granted; until then email to unverified clubs is rejected.
    // ⚠️ POPIA: these route chair PII to SES (Ireland) + Meta (global) — a documented
    // cross-border transfer. See docs/guides/popia-compliance.md.
    const fromEmail = new sst.Secret('FromEmail', '');
    // Veterans-candidate handle HMAC key (ADR 0013). Defaulted to '' like FromEmail so the stack
    // deploys before it's set; env.ts:candidateHandleSecret() FAILS CLOSED on empty off-local, so
    // the finder 500s rather than mint guessable handles. Set before deploy:
    //   sst secret set CandidateHandleSecret $(openssl rand -hex 32) --stage <stage>
    const candidateHandleSecret = new sst.Secret('CandidateHandleSecret', '');
    const whatsappAccessToken = new sst.Secret('WhatsappAccessToken', '');
    const whatsappPhoneNumberId = new sst.Secret('WhatsappPhoneNumberId', '');
    // Union-admin cell for the captain's-report ops digest (one WhatsApp status line after a
    // sync run with report activity). '' ⇒ the digest is off. Never commit the number:
    //   sst secret set OpsDigestCell <cell> --stage <stage>
    const opsDigestCell = new sst.Secret('OpsDigestCell', '');
    // ── Medicoach fixture/result sync (ADR 0016) ── Smart club PULLS from medicoach. The URL
    // is the medicoach API base (e.g. https://api.medicoach.co.za); the secret is the shared
    // HMAC key (== medicoach's SmartClubSyncSecret). Both default to '' and an empty value is
    // the DRY-RUN switch: the puller logs the request it would make and calls nothing. Set
    // them only after a dry-run weekend:
    //   sst secret set MedicoachSyncUrl https://… --stage <stage>
    //   sst secret set MedicoachSyncSecret $(openssl rand -hex 32) --stage <stage>
    const medicoachSyncUrl = new sst.Secret('MedicoachSyncUrl', '');
    const medicoachSyncSecret = new sst.Secret('MedicoachSyncSecret', '');
    // Per-tenant sync keys (sync auth v2, contract §10). JSON
    // {"<tenant>": {"kid": "<kid>", "secret": "<hex>"}, ...}; each kid and secret is the one
    // medicoach registered for that tenant. '' ⇒ every tenant signs legacy v1 with
    // MedicoachSyncSecret (which stays the dry-run switch). A malformed value or entry is logged
    // loudly and that tenant (or every tenant, for bad JSON) falls back to legacy v1:
    //   sst secret set MedicoachSyncKeys '{"<tenant>":{"kid":"<kid>","secret":"<hex>"}}' --stage <stage>
    // Each secret: ≥ 32 characters once trimmed, no comma (as medicoach requires). Exposure: the
    // value also reaches both functions as the plain env var MEDICOACH_SYNC_KEYS, so a read of
    // either function's configuration reads EVERY tenant's key (docs/runbooks/medicoach-sync-keys.md).
    const medicoachSyncKeys = new sst.Secret('MedicoachSyncKeys', '');
    // Player ref v2 pepper (contract §11): `<pepperKid>:<secret>`, the same value medicoach
    // holds. Set ⇒ player rows get a peppered v2 ref key and every player push carries `refV2`
    // next to the v1 ref (and `features.syncRefV2Only` can switch a tenant to v2 refs only).
    // '' ⇒ no refV2 is sent; malformed ⇒ logged loudly and treated as unset:
    //   sst secret set SyncRefPepper "<pepperKid>:$(openssl rand -hex 32)" --stage <stage>
    const syncRefPepper = new sst.Secret('SyncRefPepper', '');
    // Captain's-report submit-once link HMAC key (ADR 0016, Slice 2). Defaulted to '' like
    // CandidateHandleSecret; env.ts:captainsReportLinkSecret() FAILS CLOSED on empty off-local,
    // so no link is minted (and no report notice sent) until it is set:
    //   sst secret set CaptainsReportLinkSecret $(openssl rand -hex 32) --stage <stage>
    const captainsReportLinkSecret = new sst.Secret('CaptainsReportLinkSecret', '');
    // Canary (decoy player) key-tag HMAC key (packages/api/src/canary.ts). The canary config row
    // stores HMAC(secret, naturalKey), never a natural key. Defaulted to '' and, unlike the keys
    // above, an empty value does NOT fail: canaries stay DARK (the seeding CLI refuses, nothing
    // matches). A config row with tags but no secret raises the CanaryConfigUnusable alarm. Set
    // before seeding any decoy (docs/runbooks/canary-players.md):
    //   sst secret set CanaryKeySecret $(openssl rand -hex 32) --stage <stage>
    const canaryKeySecret = new sst.Secret('CanaryKeySecret', '');
    // Per-kind signing keys for the public links (security plan Task 4.3, link-keys.ts):
    // captain's report (/r/), squad selection (/sq/) and document request (/d/). Each value is
    // `kid:secret[,kid:secret]`; the FIRST entry signs, every entry verifies. '' (the default)
    // keeps signing legacy links with CaptainsReportLinkSecret, which also still verifies every
    // link without a kid. Rotation: docs/runbooks/link-key-rotation.md.
    //   sst secret set CaptainsReportLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
    //   sst secret set SquadLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
    //   sst secret set DocRequestLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
    const captainsReportLinkKeys = new sst.Secret('CaptainsReportLinkKeys', '');
    const squadLinkKeys = new sst.Secret('SquadLinkKeys', '');
    const docRequestLinkKeys = new sst.Secret('DocRequestLinkKeys', '');
    // Template NAMES/languages are NOT secrets — they live in the code registry
    // packages/api/src/notify/whatsapp-templates.ts. A template name only changes when
    // the template is created/renamed in Meta (a code change, since the sender's param
    // shape moves with it), so the former WhatsappInviteTemplate/WhatsappStaffTemplate/
    // WhatsappReglinkTemplate/WhatsappClearanceTemplate secrets were removed. Any values
    // set for them on a stage are now inert. Only the WhatsApp token + phone-number id
    // (above) are real secrets.

    // ── Error monitoring (Sentry, EU region — medicoach-ap on de.sentry.io) ──
    // DSNs are non-secret but kept out of the repo so they're set per-account without
    // code edits. Empty by default → the SDK init is a guarded no-op until set, so the
    // stack deploys before Sentry is provisioned (mirrors the FromEmail pattern above).
    //   sst secret set SentryDsnApi <dolphins-api DSN>
    //   sst secret set SentryDsnWeb <dolphins-web DSN>
    const sentryDsnApi = new sst.Secret('SentryDsnApi', '');
    const sentryDsnWeb = new sst.Secret('SentryDsnWeb', '');

    // ── Bot check (Cloudflare Turnstile, security plan Task 1.2) ──
    // The public club signup, official signup and player registration forms. Both default to
    // '': with the SECRET empty the API skips the check, logs a warning and counts
    // `TurnstileUnconfigured` (packages/api/src/turnstile.ts), so nothing breaks before the
    // widget exists. With the SITE KEY empty the forms render no widget. Set both together:
    //   sst secret set TurnstileSiteKey <site key> --stage <stage>
    //   sst secret set TurnstileSecretKey <secret key> --stage <stage>
    // The site key is public (it is baked into the SPA); only the secret is a secret.
    const turnstileSiteKey = new sst.Secret('TurnstileSiteKey', '');
    const turnstileSecretKey = new sst.Secret('TurnstileSecretKey', '');
    // Build-time only — @sentry/vite-plugin uses it to create the release + upload the
    // hidden source maps. NOT a VITE_ var, so it is never inlined into the bundle. Empty →
    // the plugin warns and skips upload (the old behaviour), so an unset secret never
    // breaks a deploy. See docs/runbooks/sentry-source-maps.md.
    //   sst secret set SentryAuthToken <org auth token> --stage prod
    const sentryAuthToken = new sst.Secret('SentryAuthToken', '');
    // One release id shared by the API + web builds so a frontend error and the API
    // call behind it correlate to the same release (and to the uploaded source maps).
    // Platform-wide prefix (one deploy serves every tenant; tenant is an event tag).
    // git is available (manual local deploy from the repo); execFile = no shell.
    // Dynamic import — SST forbids top-level imports in sst.config.ts.
    const { execFileSync } = await import('node:child_process');
    const gitSha = execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim();
    const sentryRelease = `smart-club@${process.env.npm_package_version ?? '0'}+${gitSha}`;

    // ── Clearance-certificate signing key (KMS, ES256) ──
    // Signs the JWS stored in each CERT# registry item and served by GET /verify/:serial.
    // Losing this key breaks verification of every certificate ever issued, so it is
    // RETAINED on delete on every stage and PROTECTED in prod (dev stays tearable-down via
    // `deploy:remove`; the retained dev key simply orphans). No rotation: a future rotation
    // ADDS a key and keeps this one for verify, selected by the JWS `kid`.
    const certSigningKey = new aws.kms.Key(
      'CertSigningKey',
      {
        description: `smart-club ${$app.stage} clearance-certificate signing (ES256)`,
        customerMasterKeySpec: 'ECC_NIST_P256',
        keyUsage: 'SIGN_VERIFY',
      },
      { retainOnDelete: true, protect: isProd },
    );
    new aws.kms.Alias(
      'CertSigningKeyAlias',
      { name: `alias/smart-club-${$app.stage}-cert-signing`, targetKeyId: certSigningKey.keyId },
      { retainOnDelete: true },
    );

    // ── API: one Hono Lambda behind a $default route ──
    // JWT is verified inside the app (aws-jwt-verify) so public routes (/tenant,
    // /register) and protected routes can coexist on one catch-all route.
    //
    // Throttle + concurrency ceiling (security plan Task 2.2). Change the numbers here only.
    // Traffic shape they are sized against: tenants have tens of clubs (12-50), so the
    // heaviest page, the admin register, fans out one roster read per club (~50 requests in a
    // second or two), and a busy match day is a few dozen people clicking. 50 requests/second
    // sustained with a 100-request burst is several times that peak, so real use never meets
    // it, while a script hammering the API is capped at the gateway before it costs a Lambda
    // run or a DynamoDB read. The per-user limiter in packages/api/src/user-rate-limit.ts is the
    // finer, per-person cap behind this one.
    //
    // Reserved concurrency caps how many API Lambdas can run at once, so a flood cannot take
    // the account's shared pool (this stack shares the AWS account with Medicoach). 50 runs
    // at ~200 ms each is ~250 requests/second, well above the gateway rate. Other stages get
    // 10, so dev and personal stages carve almost nothing out of that pool.
    const API_THROTTLE_RATE_PER_SECOND = 50;
    const API_THROTTLE_BURST = 100;
    const API_RESERVED_CONCURRENCY = isProd ? 50 : 10;
    const api = new sst.aws.ApiGatewayV2('Api', {
      // Gateway CORS OFF (owner decision, Dec 2026; ADR 0029 decision 3): every request,
      // preflights included, reaches the Lambda, whose Hono CORS middleware
      // (packages/api/src/origins.ts) is the single source. SST's default would be every
      // origin, header and method, so `false` must stay explicit. See API_GATEWAY_CORS in
      // infra/security-headers.ts for the trade-offs.
      cors: API_GATEWAY_CORS,
      // Prod: dedicated regional custom domain so the Host header carries the tenant
      // (raw execute-api hosts resolve to null). dns:false — CNAME added manually at
      // the external DNS provider. With a domain set, `api.url` becomes the custom URL,
      // so VITE_API_URL + ALLOWED_ORIGINS below pick it up automatically.
      domain: isProd ? { name: primaryVanity.apiHost, dns: false, cert: API_CERT_ARN } : undefined,
      // Access log (security plan Phase 0): SST's default format records `$context.path`, the
      // raw request path, which carries link tokens (`/r/<token>`, `/sq/<token>`, `/d/<token>`,
      // the id-doc `:nk` segments). This format is SST's minus the path: `routeKey` only (always
      // `$default` here). The Lambda writes its own `request` line per request instead
      // (packages/api/src/request-log.ts): the Hono route pattern, safe path params, status and
      // the caller's sub, joined to this line by `requestId`.
      // Query strings (`?t=`) are never in any `$context` field this format uses.
      transform: {
        stage: (args) => {
          // Default-route throttle: covers the one `$default` route, so every request.
          // Over the limit, API Gateway answers 429 itself (counted by the Api4xxSpike alarm).
          args.defaultRouteSettings = {
            throttlingRateLimit: API_THROTTLE_RATE_PER_SECOND,
            throttlingBurstLimit: API_THROTTLE_BURST,
          };
          args.accessLogSettings = $output(args.accessLogSettings).apply((settings) => ({
            destinationArn: settings!.destinationArn,
            // Written as a literal (not JSON.stringify of quoted strings, as SST's default does)
            // so each line is plain JSON: strings quoted once, status and latency as numbers.
            format: [
              '{"requestTime":"$context.requestTime"',
              '"requestId":"$context.requestId"',
              '"httpMethod":"$context.httpMethod"',
              '"routeKey":"$context.routeKey"',
              '"status":$context.status',
              '"responseLatency":$context.responseLatency',
              '"integrationRequestId":"$context.integration.requestId"',
              '"integrationStatus":"$context.integration.status"',
              '"integrationLatency":"$context.integration.latency"',
              '"integrationServiceStatus":"$context.integration.integrationStatus"',
              '"ip":"$context.identity.sourceIp"',
              '"userAgent":"$context.identity.userAgent"}',
            ].join(','),
          }));
        },
      },
    });
    // Additional enabled vanity API hosts (beyond the primary that have their OWN
    // apiHost): SST's `domain:` takes one host, so the rest are raw API GW custom
    // domains mapped onto the same HTTP API. A vanity tenant WITHOUT an apiHost shares
    // SHARED_API_HOST instead, so skip those here. Stage is SST's fixed '$default' (see
    // .sst/platform/src/components/aws/apigatewayv2.ts createStage()).
    if (isProd) {
      for (const v of extraVanity) {
        if (!v.apiHost) continue;
        const dn = new aws.apigatewayv2.DomainName(`ApiDomain${v.slug}`, {
          domainName: v.apiHost,
          domainNameConfiguration: {
            certificateArn: API_CERT_ARN,
            endpointType: 'REGIONAL',
            securityPolicy: 'TLS_1_2',
          },
        });
        new aws.apigatewayv2.ApiMapping(`ApiMapping${v.slug}`, {
          apiId: api.nodes.api.id,
          domainName: dn.id,
          stage: '$default',
        });
      }
    }
    // The ONE shared API host for wildcard tenants (scheme 1). The API resolves the
    // tenant from the request's Origin header when hit here (Host is api.club.* for
    // everyone). Its own single-name af-south-1 cert, so the existing per-vanity
    // API_CERT_ARN stays untouched. targetDomainName feeds the DNS sheet.
    let sharedApiCnameTarget: string | ReturnType<typeof $interpolate> = '';
    if (wildcardEnabled) {
      const sharedDn = new aws.apigatewayv2.DomainName('ApiDomainShared', {
        domainName: SHARED_API_HOST,
        domainNameConfiguration: {
          certificateArn: SHARED_API_CERT_ARN,
          endpointType: 'REGIONAL',
          securityPolicy: 'TLS_1_2',
        },
      });
      new aws.apigatewayv2.ApiMapping('ApiMappingShared', {
        apiId: api.nodes.api.id,
        domainName: sharedDn.id,
        stage: '$default',
      });
      sharedApiCnameTarget = sharedDn.domainNameConfiguration.targetDomainName;
    }
    // ── Web: browser security headers (security plan Task 6.2, ADR 0029) ──
    // One CloudFront response-headers policy on the SPA distribution: HSTS, nosniff, framing
    // (X-Frame-Options SAMEORIGIN — see infra/security-headers.ts for why not DENY), a
    // Referrer-Policy, and the CSP. The CSP goes out REPORT-ONLY (CSP_ENFORCE=false) until a
    // clean report window; reports go to the web Sentry project when its DSN is set. The
    // policy is built from index.html as committed: its one inline script is allowed by hash.
    // NB: this account shares CloudFront quotas with Medicoach (20 custom response-headers
    // policies by default) — check the count before the first deploy (runbook).
    const { readFileSync } = await import('node:fs');
    const indexHtmlScriptHashes = inlineScriptHashes(readFileSync('index.html', 'utf8'));
    // S3 sources are the two buckets' own hosts (resolved at deploy), never a region wildcard.
    const spaCspValue = $output([sentryDsnWeb.value, uploads.name, tutorialAssets.name]).apply(
      ([dsn, uploadsBucket, tutorialsBucket]) =>
        spaCsp({
          apiOrigins: spaApiOrigins(
            isProd,
            enabledVanity.map((v) => v.apiHost),
            SHARED_API_HOST,
          ),
          inlineScriptHashes: indexHtmlScriptHashes,
          reportUri: sentryCspReportUri(dsn),
          s3Buckets: [uploadsBucket, tutorialsBucket],
        }),
    );
    const webSecurityHeaders = new aws.cloudfront.ResponseHeadersPolicy('WebSecurityHeaders', {
      name: `smart-club-${$app.stage}-web-security`,
      comment: `smart-club ${$app.stage} SPA security headers`,
      securityHeadersConfig: {
        strictTransportSecurity: {
          accessControlMaxAgeSec: HSTS_MAX_AGE_SECONDS,
          includeSubdomains: false,
          preload: false,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: 'SAMEORIGIN', override: true },
        referrerPolicy: { referrerPolicy: 'strict-origin-when-cross-origin', override: true },
        ...(CSP_ENFORCE
          ? { contentSecurityPolicy: { contentSecurityPolicy: spaCspValue, override: true } }
          : {}),
      },
      ...(CSP_ENFORCE
        ? {}
        : {
            customHeadersConfig: {
              items: [{ header: cspHeaderName(false), value: spaCspValue, override: true }],
            },
          }),
    });

    // ── Web: existing StaticSite, now wired to the API + Cognito ──
    const web = new sst.aws.StaticSite('Web', {
      build: { command: 'npm run build', output: 'dist' },

      // Prod: serve at the primary union's custom domain, with every other enabled
      // vanity webHost (+ www variants) as aliases on the SAME distribution — one
      // multi-SAN us-east-1 cert covers all of them. dns:false — CNAMEs added manually
      // at each client's external DNS provider. Aliases (not redirects) keep DNS to
      // simple same-target CNAMEs.
      // The wildcard alias (WILDCARD_WEB_ALIAS) rides here once wildcardEnabled — the
      // reissued WEB_CERT_ARN must cover it (a single-label `*.club.…`; www.<slug>.club
      // is NOT covered and is never advertised). One alias serves every wildcard tenant.
      domain: isProd
        ? {
            name: primaryVanity.webHost,
            dns: false,
            cert: WEB_CERT_ARN,
            aliases: [
              ...(primaryVanity.www ? [`www.${primaryVanity.webHost}`] : []),
              ...extraVanity.flatMap((v) => [v.webHost, ...(v.www ? [`www.${v.webHost}`] : [])]),
              ...(wildcardEnabled ? [WILDCARD_WEB_ALIAS] : []),
            ],
          }
        : undefined,

      // Vite bakes these at build time (one platform build; tenant is resolved at
      // runtime by hostname). See docs/architecture/0002.
      environment: {
        VITE_API_URL: api.url,
        VITE_USER_POOL_ID: userPool.id,
        VITE_USER_POOL_CLIENT_ID: userPoolClient.id,
        VITE_AWS_REGION: 'af-south-1',
        // Tenant fallback for bare/www hosts, and the host→tenant map mirroring the API
        // (so dolphinspipeline.* → dolphins client-side too). Empty map off-prod.
        VITE_DEFAULT_TENANT: 'dolphins',
        VITE_TENANT_HOST_MAP: JSON.stringify(isProd ? TENANT_HOST_MAP : {}),
        // Web host → API origin (JSON). apiBase() in src/api.ts consults this at
        // runtime so each vanity web host talks to its own API host (the API
        // resolves tenant from ITS OWN Host header). Empty off-prod → apiBase()
        // falls back to VITE_API_URL.
        VITE_API_HOST_MAP: JSON.stringify(isProd ? apiHostMap(VANITY) : {}),
        // ── Wildcard platform (scheme 1), SPA side ── mirror of the API envs above.
        // '1' arms resolveTenantSlug()'s wildcard-suffix fallback, apiBase()'s shared
        // API host, and the D5 canonical-origin redirect. Inert off-prod / pre-rollout.
        VITE_WILDCARD_ENABLED: wildcardEnabled ? '1' : '',
        VITE_WILDCARD_WEB_SUFFIX: isProd ? WILDCARD_WEB_SUFFIX : '',
        VITE_SHARED_API_URL: isProd ? `https://${SHARED_API_HOST}` : '',
        VITE_WEB_ORIGIN_MAP: JSON.stringify(isProd ? webOriginMap(VANITY) : {}),
        // Sentry (errors only). Empty DSN → the SPA init is a no-op. These are set as
        // real env vars in the `npm run build` child SST spawns, so the SDK (reads
        // import.meta.env) and @sentry/vite-plugin (reads process.env.VITE_SENTRY_RELEASE)
        // resolve the SAME release — events and uploaded source maps line up.
        VITE_SENTRY_DSN: sentryDsnWeb.value,
        // Turnstile widget on the public forms (public value). Empty → no widget.
        VITE_TURNSTILE_SITE_KEY: turnstileSiteKey.value,
        VITE_SENTRY_ENVIRONMENT: $app.stage,
        VITE_SENTRY_RELEASE: sentryRelease,
        // Build child process only (source-map upload); not VITE_-prefixed → not in the bundle.
        SENTRY_AUTH_TOKEN: sentryAuthToken.value,
      },

      // ── SPA fallback ──
      // Remap 403/404 to 200 + index.html so React Router deep links resolve.
      // (API authz 403s are API Gateway responses, unaffected by this CDN rule.)
      transform: {
        cdn: (args) => {
          args.customErrorResponses = [
            { errorCode: 403, responseCode: 200, responsePagePath: '/index.html' },
            { errorCode: 404, responseCode: 200, responsePagePath: '/index.html' },
          ];
          // The security headers above, on every response the distribution serves.
          args.defaultCacheBehavior = $resolve([
            $output(args.defaultCacheBehavior),
            webSecurityHeaders.id,
          ] as const).apply(([behavior, responseHeadersPolicyId]) => ({
            ...behavior,
            responseHeadersPolicyId,
          }));
        },
      },

      // ── Cache headers ──
      // Only Vite's hashed assets/** are immutable; unhashed public files get 1 day.
      // ⚠️ fileOptions REPLACES the platform's default '**' upload: a file matching
      // no entry is silently never uploaded. The list is processed in reverse with
      // first-processed-wins dedupe, so the catch-all must come FIRST and the
      // specific overrides after it.
      assets: {
        fileOptions: [
          { files: '**', cacheControl: 'public,max-age=86400' },
          {
            files: '**/*.html',
            cacheControl: 'max-age=0,no-cache,no-store,must-revalidate',
          },
          {
            files: 'assets/**',
            cacheControl: 'public,max-age=31536000,immutable',
          },
        ],
      },
    });

    // Captain's-report links point at the PLATFORM host in prod (the /r/<token> page is
    // tenant-independent, like /verify, and the WhatsApp template's URL button is registered
    // against it); other stages use their own CloudFront URL.
    const captainsReportLinkBaseUrl = isProd
      ? wildcardEnabled
        ? `https://platform${WILDCARD_WEB_SUFFIX}`
        : `https://${primaryVanity.webHost}`
      : web.url;

    // ── Medicoach sync puller (ADR 0016) ── One cron, every 15 minutes, all day (user
    // decision: worst-case 15 min delay at ~672 runs a week). It pulls changed fixtures for
    // every tenant with `features.medicoachSync`; a quiet run is a handful of small reads.
    // Dry-runs (logs only) while the MedicoachSync* secrets are empty.
    // Fixed quarter-hour marks (not a drifting rate) so one run lands at 18:00 UTC = 20:00
    // SAST, when queued captain's report notices are released (REPORT_NOTICE_HOUR).
    // Declared before the API route: the API invokes this function asynchronously for one
    // tenant after a result correction (contract §9; packages/api/src/medicoach-sync/sync-trigger.ts).
    const medicoachSyncPuller = new sst.aws.Cron('MedicoachSyncPuller', {
      schedule: 'cron(0/15 * * * ? *)',
      function: {
        handler: 'packages/api/src/medicoach-sync/cron.handler',
        link: [
          table,
          medicoachSyncUrl,
          medicoachSyncSecret,
          medicoachSyncKeys,
          syncRefPepper,
          fromEmail,
          whatsappAccessToken,
          whatsappPhoneNumberId,
          opsDigestCell,
          captainsReportLinkSecret,
          canaryKeySecret,
          captainsReportLinkKeys,
          squadLinkKeys,
          docRequestLinkKeys,
        ],
        // A stored result opens captain's reports and emails the link (SES, eu-west-1).
        permissions: [{ actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: ['*'] }],
        timeout: '5 minutes',
        environment: {
          TABLE_NAME: table.name,
          STAGE: $app.stage,
          SENTRY_DSN: sentryDsnApi.value,
          SENTRY_RELEASE: sentryRelease,
          MEDICOACH_SYNC_URL: medicoachSyncUrl.value,
          MEDICOACH_SYNC_SECRET: medicoachSyncSecret.value,
          MEDICOACH_SYNC_KEYS: medicoachSyncKeys.value,
          SYNC_REF_PEPPER: syncRefPepper.value,
          // Player push rows per POST (deploy env; '' ⇒ the contract cap, 50). Clamped 1..50.
          MEDICOACH_SYNC_BATCH_SIZE: process.env.MEDICOACH_SYNC_BATCH_SIZE ?? '',
          // Captain's-report notices (same dry-run rules as the API: empty secrets ⇒ log only).
          SES_REGION: 'eu-west-1',
          FROM_EMAIL: fromEmail.value,
          WHATSAPP_ACCESS_TOKEN: whatsappAccessToken.value,
          WHATSAPP_PHONE_NUMBER_ID: whatsappPhoneNumberId.value,
          // Captain's-report ops digest recipient — '' ⇒ off.
          OPS_DIGEST_CELL: opsDigestCell.value,
          NOTIFY_DRY_RUN: process.env.NOTIFY_DRY_RUN ?? '',
          CAPTAINS_REPORT_LINK_SECRET: captainsReportLinkSecret.value,
          CAPTAINS_REPORT_LINK_KEYS: captainsReportLinkKeys.value,
          SQUAD_LINK_KEYS: squadLinkKeys.value,
          DOC_REQUEST_LINK_KEYS: docRequestLinkKeys.value,
          CAPTAINS_REPORT_LINK_BASE_URL: captainsReportLinkBaseUrl,
          // The player push leaves canaries out (canary.ts): '' ⇒ canaries dark.
          CANARY_KEY_SECRET: canaryKeySecret.value,
        },
      },
    });

    // The API's async invoke after a correction must not be retried by Lambda: a failed run is
    // picked up by the next 15-minute run anyway, and a retry would only repeat the pull. This
    // applies to every async invoke of the function, the schedule's included (it runs again in
    // 15 minutes regardless).
    new aws.lambda.FunctionEventInvokeConfig('MedicoachSyncPullerAsyncConfig', {
      functionName: medicoachSyncPuller.nodes.function.name,
      maximumRetryAttempts: 0,
    });

    // Declared AFTER the web StaticSite: non-prod VERIFY_BASE_URL is `web.url`. No cycle — the
    // site depends only on the gateway's url, never on this route's function.
    const apiRoute = api.route('$default', {
      handler: 'packages/api/src/index.handler',
      // Linking grants IAM + Resource access. userPool link lets the API call
      // AdminCreateUser for the invite flow.
      link: [
        table,
        uploads,
        // Logo uploads: the platform portal presigns POSTs into the public
        // tutorial-assets bucket under branding/<slug>/ (login pages need the
        // logo unauthenticated, so the private Uploads bucket is wrong for it).
        tutorialAssets,
        userPool,
        userPoolClient,
        fromEmail,
        candidateHandleSecret,
        whatsappAccessToken,
        whatsappPhoneNumberId,
        opsDigestCell,
        // POST /integrations/medicoach/sync-now runs the puller in the API Lambda.
        medicoachSyncUrl,
        medicoachSyncSecret,
        medicoachSyncKeys,
        syncRefPepper,
        captainsReportLinkSecret,
        canaryKeySecret,
        captainsReportLinkKeys,
        squadLinkKeys,
        docRequestLinkKeys,
        turnstileSecretKey,
      ],
      // SES isn't covered by `link` (it's not an SST resource), so grant it directly.
      // SES authorizes by verified identity, not resource ARN, hence resources: ['*'].
      // Works cross-region/same-account: this stack deploys with the medicoach profile,
      // so the Lambda role can SendEmail for that account's eu-west-1 identity.
      permissions: [
        { actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: ['*'] },
        { actions: ['kms:Sign', 'kms:GetPublicKey'], resources: [certSigningKey.arn] },
        // A result correction queues a one-tenant sync run (async invoke, never awaited).
        {
          actions: ['lambda:InvokeFunction'],
          resources: [medicoachSyncPuller.nodes.function.arn],
        },
      ],
      // Two external calls (SES + Meta), each with up to 3 backoff retries, can run long
      // on a bad day; give the handler headroom over the worst case.
      timeout: '30 seconds',
      // See API_RESERVED_CONCURRENCY above.
      concurrency: { reserved: API_RESERVED_CONCURRENCY },
      environment: {
        USER_POOL_ID: userPool.id,
        USER_POOL_CLIENT_ID: userPoolClient.id,
        UPLOADS_BUCKET: uploads.name,
        TABLE_NAME: table.name,
        // STAGE gates the dev-only x-tenant header (prod resolves tenant by host).
        STAGE: $app.stage,
        // The sync cron Lambda, invoked with `{ tenant, reason }` after a result correction.
        MEDICOACH_SYNC_FUNCTION_NAME: medicoachSyncPuller.nodes.function.name,
        // Sentry (errors only). Empty DSN → instrument.ts init is a no-op. STAGE is
        // reused as the Sentry `environment`; SENTRY_RELEASE matches the web build.
        SENTRY_DSN: sentryDsnApi.value,
        SENTRY_RELEASE: sentryRelease,
        // Turnstile bot check on the public forms. Empty → skipped with a warning (turnstile.ts).
        TURNSTILE_SECRET_KEY: turnstileSecretKey.value,
        // Base URL (public S3) for the tutorial videos. DEFAULT_TUTORIALS builds
        // absolute `${TUTORIALS_BASE_URL}/tutorials/<file>` links from this.
        TUTORIALS_BASE_URL: tutorialsBaseUrl,
        // Bucket name for the platform logo-upload presigned POSTs (branding/<slug>/…).
        TUTORIALS_BUCKET: tutorialAssets.name,
        // Host→tenant map for custom domains (JSON). Consulted by resolveTenant() before
        // the leftmost-label fallback. Empty off-prod (dev uses the x-tenant header).
        TENANT_HOST_MAP: JSON.stringify(isProd ? TENANT_HOST_MAP : {}),
        // Trusted CORS origins (custom tenant domains in prod). The web app is cross-origin
        // to the API (different subdomains), so its origin must be listed here.
        // Enumerated per enabled vanity entry — no suffix matching (originAllowed()
        // also anti-phishing-validates invite/reg-link URLs).
        ALLOWED_ORIGINS: isProd
          ? allowedOrigins(VANITY).join(',')
          : (process.env.ALLOWED_ORIGINS ?? ''),
        // ── Wildcard platform (scheme 1) ── Inert until WILDCARD_ENABLED='1'. See
        // infra/tenants.ts + packages/api/src/{auth,origins}.ts.
        // '1' arms the Origin-based tenant resolution on SHARED_API_HOST, the wildcard
        // CORS/canonical-origin logic, and the DNS sheet's "already live" copy.
        WILDCARD_ENABLED: wildcardEnabled ? '1' : '',
        // The shared API host + web wildcard suffix the resolver/origins logic keys on.
        SHARED_API_HOST: isProd ? SHARED_API_HOST : '',
        WILDCARD_WEB_SUFFIX: isProd ? WILDCARD_WEB_SUFFIX : '',
        // slug → canonical vanity web origin (JSON). canonicalWebOrigin() falls back to
        // `https://<slug>${WILDCARD_WEB_SUFFIX}` for tenants not in this map.
        WEB_ORIGIN_MAP: JSON.stringify(isProd ? webOriginMap(VANITY) : {}),
        // Real CNAME targets for the operator DNS sheet (empty → the sheet shows a hint).
        WEB_CNAME_TARGET: isProd ? WEB_CNAME_TARGET : '',
        SHARED_API_CNAME_TARGET: sharedApiCnameTarget,
        // Outbound messaging. SES_REGION must stay eu-west-1 — that's where the
        // verified identity with production access lives (this account's af-south-1
        // SES exists but is sandboxed: unverified recipients are rejected).
        SES_REGION: 'eu-west-1',
        FROM_EMAIL: fromEmail.value,
        // Veterans-candidate handle HMAC key (ADR 0013). Empty until set → fails closed off-local.
        CANDIDATE_HANDLE_SECRET: candidateHandleSecret.value,
        // Canary key-tag HMAC key (canary.ts). Empty ⇒ canaries dark, never a failure.
        CANARY_KEY_SECRET: canaryKeySecret.value,
        WHATSAPP_ACCESS_TOKEN: whatsappAccessToken.value,
        WHATSAPP_PHONE_NUMBER_ID: whatsappPhoneNumberId.value,
        // Captain's-report ops digest recipient ("Sync now" runs the same sync) — '' ⇒ off.
        OPS_DIGEST_CELL: opsDigestCell.value,
        // Medicoach sync (ADR 0016) — empty ⇒ the "Sync now" route dry-runs.
        MEDICOACH_SYNC_URL: medicoachSyncUrl.value,
        MEDICOACH_SYNC_SECRET: medicoachSyncSecret.value,
        MEDICOACH_SYNC_KEYS: medicoachSyncKeys.value,
        SYNC_REF_PEPPER: syncRefPepper.value,
        // Player push rows per POST (deploy env; '' ⇒ the contract cap, 50). Clamped 1..50.
        MEDICOACH_SYNC_BATCH_SIZE: process.env.MEDICOACH_SYNC_BATCH_SIZE ?? '',
        // Template names/languages come from the code registry (whatsapp-templates.ts),
        // not the Lambda env — see the note by the secrets above.
        // Force dry-run regardless of secrets (set NOTIFY_DRY_RUN=1 in the deploy env)
        // — the verified-only/dry-run gate while awaiting SES production access.
        NOTIFY_DRY_RUN: process.env.NOTIFY_DRY_RUN ?? '',
        // Clearance certificates: the KMS key that signs each certificate's JWS, and the
        // origin the printed QR code points at (`${VERIFY_BASE_URL}/verify/<serial>`).
        // That URL is printed on paper forever, so it is a PLATFORM host, never a tenant
        // vanity domain (those churn): prod uses the reserved `platform` label on the
        // wildcard suffix (armed since Jul 2026; primary vanity host only as a pre-wildcard
        // fallback), non-prod the stage's own CloudFront URL.
        CERT_SIGNING_KEY_ARN: certSigningKey.arn,
        VERIFY_BASE_URL: isProd
          ? wildcardEnabled
            ? `https://platform${WILDCARD_WEB_SUFFIX}`
            : `https://${primaryVanity.webHost}`
          : web.url,
        // Captain's-report links (`${base}/r/<token>`) — tenant-independent page on the
        // platform host, like /verify (see captainsReportLinkBase).
        CAPTAINS_REPORT_LINK_SECRET: captainsReportLinkSecret.value,
        CAPTAINS_REPORT_LINK_KEYS: captainsReportLinkKeys.value,
        SQUAD_LINK_KEYS: squadLinkKeys.value,
        DOC_REQUEST_LINK_KEYS: docRequestLinkKeys.value,
        CAPTAINS_REPORT_LINK_BASE_URL: captainsReportLinkBaseUrl,
      },
      nodejs: { install: ['aws-jwt-verify'] },
      // The certificate renderer's EB Garamond TTFs are read from disk at runtime, which
      // esbuild can't see — without this they silently miss the bundle and the first
      // issuance fails. Lands at <function root>/certificates/fonts (see render-common.ts).
      copyFiles: [{ from: 'packages/api/src/certificates/fonts', to: 'certificates/fonts' }],
    });

    // ── Fixture reminders cron ── daily 05:00 UTC = 07:00 SAST. Reminds club chairs of upcoming
    // fixtures for every tenant whose operator enabled `fixtureReminders`. Mirrors the API
    // function's link + env for exactly what the reminder path touches (DynamoDB, SES, Meta,
    // Sentry, the canonical-origin map for the portal link) — deliberately NOT the Cognito /
    // uploads / KMS / candidate-handle grants, which this job never uses (least privilege).
    new sst.aws.Cron('FixtureReminders', {
      schedule: 'cron(0 5 * * ? *)',
      function: {
        handler: 'packages/api/src/crons/fixture-reminders.handler',
        link: [table, fromEmail, whatsappAccessToken, whatsappPhoneNumberId],
        // Same SES grant as the API (SES authorizes by verified identity, not resource ARN).
        permissions: [{ actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: ['*'] }],
        // Sequential sends across every tenant/club, each with provider backoff retries.
        timeout: '5 minutes',
        environment: {
          TABLE_NAME: table.name,
          STAGE: $app.stage,
          SENTRY_DSN: sentryDsnApi.value,
          SENTRY_RELEASE: sentryRelease,
          // canonicalWebOrigin() (the reminder's portal link) reads these three.
          WEB_ORIGIN_MAP: JSON.stringify(isProd ? webOriginMap(VANITY) : {}),
          WILDCARD_ENABLED: wildcardEnabled ? '1' : '',
          WILDCARD_WEB_SUFFIX: isProd ? WILDCARD_WEB_SUFFIX : '',
          SES_REGION: 'eu-west-1',
          FROM_EMAIL: fromEmail.value,
          WHATSAPP_ACCESS_TOKEN: whatsappAccessToken.value,
          WHATSAPP_PHONE_NUMBER_ID: whatsappPhoneNumberId.value,
          NOTIFY_DRY_RUN: process.env.NOTIFY_DRY_RUN ?? '',
        },
      },
    });

    // ── Clearance reminders cron ── daily 05:00 UTC = 07:00 SAST. Nudges the source chair of every
    // clearance pending ≥ 7 days (again every 7 days) and emails each tenant's admins a digest.
    // Same least-privilege link/env as FixtureReminders, including the portal-origin vars (each
    // reminder and digest line carries a deep link to its clearance).
    new sst.aws.Cron('ClearanceReminders', {
      schedule: 'cron(0 5 * * ? *)',
      function: {
        handler: 'packages/api/src/crons/clearance-reminders.handler',
        link: [table, fromEmail, whatsappAccessToken, whatsappPhoneNumberId, canaryKeySecret],
        permissions: [{ actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: ['*'] }],
        timeout: '5 minutes',
        environment: {
          TABLE_NAME: table.name,
          STAGE: $app.stage,
          SENTRY_DSN: sentryDsnApi.value,
          SENTRY_RELEASE: sentryRelease,
          // canonicalWebOrigin() (the reminder + digest clearance links) reads these three.
          WEB_ORIGIN_MAP: JSON.stringify(isProd ? webOriginMap(VANITY) : {}),
          WILDCARD_ENABLED: wildcardEnabled ? '1' : '',
          WILDCARD_WEB_SUFFIX: isProd ? WILDCARD_WEB_SUFFIX : '',
          SES_REGION: 'eu-west-1',
          FROM_EMAIL: fromEmail.value,
          WHATSAPP_ACCESS_TOKEN: whatsappAccessToken.value,
          WHATSAPP_PHONE_NUMBER_ID: whatsappPhoneNumberId.value,
          NOTIFY_DRY_RUN: process.env.NOTIFY_DRY_RUN ?? '',
          // Reminders leave canaries out (canary.ts): '' ⇒ canaries dark.
          CANARY_KEY_SECRET: canaryKeySecret.value,
        },
      },
    });

    // ── Official appointment notices cron ── every 5 minutes. Drains the queued
    // NOTIFY#officials ledger rows the two appointment routes enqueue (manual PUT + workbook
    // confirm) and emails / WhatsApps each newly appointed umpire or referee. Same least-privilege
    // link/env as FixtureReminders minus the portal-origin vars (the notice carries no link).
    new sst.aws.Cron('OfficialNotices', {
      schedule: 'rate(5 minutes)',
      function: {
        handler: 'packages/api/src/crons/official-notices.handler',
        link: [table, fromEmail, whatsappAccessToken, whatsappPhoneNumberId],
        permissions: [{ actions: ['ses:SendEmail', 'ses:SendRawEmail'], resources: ['*'] }],
        timeout: '5 minutes',
        // Rows stay `queued` during the send (no claim step), so two overlapping runs could
        // double-send the tail of a slow drain. One reserved slot makes runs strictly serial:
        // a throttled tick is retried later and finds those rows `completed`.
        concurrency: { reserved: 1 },
        environment: {
          TABLE_NAME: table.name,
          STAGE: $app.stage,
          SENTRY_DSN: sentryDsnApi.value,
          SENTRY_RELEASE: sentryRelease,
          SES_REGION: 'eu-west-1',
          FROM_EMAIL: fromEmail.value,
          WHATSAPP_ACCESS_TOKEN: whatsappAccessToken.value,
          WHATSAPP_PHONE_NUMBER_ID: whatsappPhoneNumberId.value,
          NOTIFY_DRY_RUN: process.env.NOTIFY_DRY_RUN ?? '',
        },
      },
    });

    // ── Security monitoring (security plan Phase 0, Task 0.3) ──
    // One SNS topic for every alarm below. The email subscription comes from ALARM_EMAIL in the
    // deploy env (never committed); AWS then emails a confirmation link that must be clicked
    // before alarms are delivered:
    //   ALARM_EMAIL=devops@medicoach.co.za npm run deploy
    // (the address Medicoach's security alerts use; docs/guides/deploy-and-spike.md). Confirm
    // the SNS subscription email after the first deploy, or no alarm arrives.
    // A PROD deploy without it fails (infra/alarms.ts): dropping the variable would delete the
    // subscription and every alarm would publish to nobody. Other stages only warn.
    // Thresholds are starting points for a small union platform, not tuned values: expect to
    // raise or lower them after the first weeks of real traffic.
    const { alarmEmailFor, CUSTOM_METRIC_ALARMS, API_5XX_ALARM } = await import('./infra/alarms');
    const alarmEmail = alarmEmailFor($app.stage, process.env);
    const alarmTopic = new aws.sns.Topic('SecurityAlarms', {
      name: `smart-club-${$app.stage}-security-alarms`,
    });
    if (alarmEmail) {
      new aws.sns.TopicSubscription('SecurityAlarmsEmail', {
        topic: alarmTopic.arn,
        protocol: 'email',
        endpoint: alarmEmail,
      });
    }
    const alarmActions = [alarmTopic.arn];
    // A metric with no data (a quiet night) is not an alarm.
    const quiet = { treatMissingData: 'notBreaching', alarmActions, okActions: [] };
    // Custom metrics (packages/api/src/metrics.ts): namespace SmartClub, dimension Stage.
    const stageDims = { Stage: $app.stage };

    // 4xx spike at the gateway (refused sign-ins, 403 sweeps, 404 walks, app 429s).
    new aws.cloudwatch.MetricAlarm('Api4xxSpike', {
      alarmDescription: 'API 4xx responses spiked (possible enumeration or scraping)',
      namespace: 'AWS/ApiGateway',
      metricName: '4xx',
      dimensions: { ApiId: api.nodes.api.id },
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: 300,
      comparisonOperator: 'GreaterThanThreshold',
      ...quiet,
    });
    // 429s specifically: HTTP APIs publish no per-status metric, so count them off the access
    // log (status is a JSON number in the format above).
    const api429Namespace = `SmartClub/AccessLog/${$app.stage}`;
    new aws.cloudwatch.LogMetricFilter('Api429Filter', {
      logGroupName: api.nodes.logGroup.name,
      pattern: '{ $.status = 429 }',
      metricTransformation: {
        name: 'Api429',
        namespace: api429Namespace,
        value: '1',
        defaultValue: '0',
      },
    });
    new aws.cloudwatch.MetricAlarm('Api429Spike', {
      alarmDescription: 'API 429 (rate-limited) responses spiked',
      namespace: api429Namespace,
      metricName: 'Api429',
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: 20,
      comparisonOperator: 'GreaterThanThreshold',
      ...quiet,
    });

    // Handler 5xx at the gateway: onError turns a thrown error into a 500 RESPONSE, which the
    // Lambda Errors metric below never counts.
    new aws.cloudwatch.MetricAlarm(API_5XX_ALARM.name, {
      alarmDescription: API_5XX_ALARM.description,
      namespace: 'AWS/ApiGateway',
      metricName: API_5XX_ALARM.metricName,
      dimensions: { ApiId: api.nodes.api.id },
      statistic: 'Sum',
      period: API_5XX_ALARM.period,
      evaluationPeriods: 1,
      threshold: API_5XX_ALARM.threshold,
      comparisonOperator: 'GreaterThanThreshold',
      ...quiet,
    });

    // API Lambda error rate (crashes, timeouts, out-of-memory): errors / invocations over 5
    // minutes, ignoring near-idle periods.
    const apiFunctionName = apiRoute.nodes.function.apply((fn) => fn.name);
    new aws.cloudwatch.MetricAlarm('ApiLambdaErrorRate', {
      alarmDescription: 'API Lambda error rate above 5% (min 20 invocations in 5 minutes)',
      evaluationPeriods: 1,
      threshold: 5,
      comparisonOperator: 'GreaterThanThreshold',
      metricQueries: [
        {
          id: 'errors',
          metric: {
            namespace: 'AWS/Lambda',
            metricName: 'Errors',
            dimensions: { FunctionName: apiFunctionName },
            stat: 'Sum',
            period: 300,
          },
        },
        {
          id: 'invocations',
          metric: {
            namespace: 'AWS/Lambda',
            metricName: 'Invocations',
            dimensions: { FunctionName: apiFunctionName },
            stat: 'Sum',
            period: 300,
          },
        },
        {
          id: 'rate',
          expression: 'IF(invocations >= 20, 100 * errors / invocations, 0)',
          label: 'Error rate (%)',
          returnData: true,
        },
      ],
      ...quiet,
    });

    // Sign-in (OTP) volume. Cognito publishes no "OTP sent" metric; SignInSuccesses'
    // SampleCount counts every authentication request on the web client (each passwordless
    // sign-in that sends a code is one), so it is the closest native signal for OTP-send abuse.
    new aws.cloudwatch.MetricAlarm('CognitoSignInVolume', {
      alarmDescription: 'Cognito sign-in (OTP) requests spiked (possible OTP-send abuse)',
      namespace: 'AWS/Cognito',
      metricName: 'SignInSuccesses',
      dimensions: { UserPool: userPool.id, UserPoolClient: userPoolClient.id },
      statistic: 'SampleCount',
      period: 900,
      evaluationPeriods: 1,
      threshold: 100,
      comparisonOperator: 'GreaterThanThreshold',
      ...quiet,
    });

    // Alarms on the API's own metrics (infra/alarms.ts lists them with their thresholds).
    for (const a of CUSTOM_METRIC_ALARMS) {
      new aws.cloudwatch.MetricAlarm(a.name, {
        alarmDescription: a.description,
        namespace: 'SmartClub',
        metricName: a.metricName,
        dimensions: { ...stageDims, ...(a.dimensions ?? {}) },
        statistic: 'Sum',
        period: a.period,
        evaluationPeriods: 1,
        threshold: a.threshold,
        comparisonOperator: 'GreaterThanThreshold',
        ...quiet,
      });
    }

    // ── Per-user limiter + read-breadth meter (security plan Task 2.2) ──
    // Custom metrics from packages/api/src/{user-rate-limit,read-breadth}.ts, on the same topic.
    const securityMetricAlarm = (
      name: string,
      metricName: string,
      threshold: number,
      period: number,
      alarmDescription: string,
    ) =>
      new aws.cloudwatch.MetricAlarm(name, {
        alarmDescription,
        namespace: 'SmartClub',
        metricName,
        dimensions: stageDims,
        statistic: 'Sum',
        period,
        evaluationPeriods: 1,
        threshold,
        comparisonOperator: 'GreaterThanOrEqualToThreshold',
        ...quiet,
      });
    // Signed-in people refused by the per-user limiter or a per-person daily cap: real use never
    // gets there, so a handful in 5 minutes is one account being scripted.
    securityMetricAlarm(
      'UserRateLimitedSpike',
      'UserRateLimited',
      20,
      300,
      'Twenty or more requests refused by the per-user limiter in 5 minutes (a scripted account)',
    );
    // The limiter cannot write its counter, so it is letting everything through (fails open).
    securityMetricAlarm(
      'UserRateLimitError',
      'UserRateLimitError',
      5,
      300,
      'The per-user limiter failed 5 or more times in 5 minutes and is letting requests through',
    );
    // Someone read more players than their roster makes plausible (shadow or enforce mode).
    securityMetricAlarm(
      'ReadBreadthExceeded',
      'ReadBreadthExceeded',
      1,
      300,
      'A signed-in person read more players than their threshold allows (possible scraping)',
    );
    // The meter cannot read its config or write a counter, so it is blind (fails open).
    securityMetricAlarm(
      'ReadBreadthError',
      'ReadBreadthError',
      5,
      300,
      'The read-breadth meter failed 5 or more times in 5 minutes and is not counting',
    );

    // POPIA erasure could not delete old S3 object versions (packages/api/src/upload-versions.ts):
    // an erased person's documents, or a prefix of an erased tenant. The 30-day noncurrent rule
    // still removes them, but the erasure was not complete, so one failure pages. (Tenant
    // erasure also stops with its rows and fence in place until a re-run purges them.)
    securityMetricAlarm(
      'UploadVersionPurgeFailed',
      'UploadVersionPurgeFailed',
      1,
      300,
      'An erasure could not delete old document versions (S3); re-run it',
    );

    // ── Signup abuse alarms (security plan Task 1.2) ──
    // Custom metrics from packages/api/src/{turnstile,signup-links}.ts and POST /club-signup
    // (namespace SmartClub, dimension Stage; see packages/api/src/metrics.ts). They go to the
    // shared `SecurityAlarms` topic above. Thresholds are starting points.
    const signupAlarm = (
      name: string,
      metricName: string,
      threshold: number,
      period: number,
      alarmDescription: string,
      statistic: 'Sum' | 'Maximum' = 'Sum',
    ) =>
      new aws.cloudwatch.MetricAlarm(name, {
        alarmDescription,
        namespace: 'SmartClub',
        metricName,
        dimensions: { Stage: $app.stage },
        statistic,
        period,
        evaluationPeriods: 1,
        threshold,
        comparisonOperator: 'GreaterThanOrEqualToThreshold',
        // A quiet period (no data) is not an alarm.
        treatMissingData: 'notBreaching',
        alarmActions,
      });
    // Many club signups in an hour: a leaked link being farmed (the d6 front door).
    signupAlarm(
      'ClubSignupBurst',
      'ClubSignupFiled',
      10,
      3600,
      'Ten or more club signups filed in an hour (possible link farming)',
    );
    // Many failed bot checks: a scripted run at the public forms.
    signupAlarm(
      'TurnstileFailedSpike',
      'TurnstileFailed',
      25,
      300,
      'Turnstile refused 25 or more form submissions in 5 minutes (scripted traffic)',
    );
    // Cloudflare unreachable: the check FAILS OPEN (owner decision, Dec 2026), so the public
    // forms are admitting submissions without a bot check. One is enough to page: the other
    // guards (rate limits, the approval queue) still hold, but the outage must be seen.
    signupAlarm(
      'TurnstileFailedOpen',
      'TurnstileFailedOpen',
      1,
      300,
      'Cloudflare Turnstile unreachable: public forms are admitting submissions WITHOUT a bot check (fail open)',
    );
    // Cloudflare reachable but answering something that is not a verdict (misconfiguration):
    // the check fails closed here, so the forms are refusing real people.
    signupAlarm(
      'TurnstileUnavailable',
      'TurnstileUnavailable',
      3,
      300,
      'Turnstile answered without a verdict: public forms are refusing submissions (fail closed)',
    );
    // A tenant's approval queue at 80% of MAX_PENDING_SIGNUPS (50, packages/api/src/index.ts):
    // 40 or more email-proven signups waiting. The depth is reported on each signup and each
    // queue read; at 50 new signups are refused.
    signupAlarm(
      'ClubSignupQueueNearCap',
      'ClubSignupQueueDepth',
      40,
      3600,
      'A club signup approval queue holds 40 or more email-proven signups (cap 50)',
      'Maximum',
    );

    return {
      url: web.url,
      api: api.url,
      userPoolId: userPool.id,
      userPoolClientId: userPoolClient.id,
      // For the tutorial-video upload runbook (docs/guides/tutorial-videos.md).
      tutorialBucket: tutorialAssets.name,
      tutorialBaseUrl: tutorialsBaseUrl,
      // Wildcard rollout (docs/runbooks/wildcard-domain-rollout.md): the shared API
      // host's CNAME target for the `api.club` record ('' until the wildcard is armed).
      sharedApiTarget: sharedApiCnameTarget,
      // Security alarms topic (subscribe with ALARM_EMAIL at deploy, see above).
      securityAlarmsTopic: alarmTopic.arn,
    };
  },
});
