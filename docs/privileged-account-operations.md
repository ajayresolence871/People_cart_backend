# Admin and Delivery Partner account operations

This backend provisions privileged accounts with the operator-only
`npm run seed:roles` command. It reads `ADMIN_NAME`, `ADMIN_EMAIL`,
`ADMIN_PASSWORD`, `DELIVERY_PARTNER_NAME`, `DELIVERY_PARTNER_EMAIL`, and
`DELIVERY_PARTNER_PASSWORD` from the backend environment. Passwords are hashed
with bcrypt before they are stored. Never commit `.env`, paste credentials into
support messages, or include password fields in diagnostic queries.

## Provision accounts

1. Configure a unique, strong password for each role in the deployment's
   secret manager (or in the ignored local `.env` for development).
2. Run `npm run seed:roles` from the backend project directory. In PowerShell,
   use `npm.cmd run seed:roles` if script execution policy blocks `npm.ps1`.
3. Verify the role and active state with the read-only query below, then test
   login through the normal application flow.

New accounts are created with the configured role and `is_active = true`.
Existing accounts with a different role are never converted. Existing active
accounts with the same role have their name and password hash updated. **Set
both configured passwords intentionally before running the script:** rerunning
the seed command rotates passwords for both active privileged accounts.

## Disabled accounts and reactivation

Rerunning the seed script does not reactivate a disabled Admin or Delivery
Partner. It stops with a safe operator-facing error before changing that
account. An authorized operator must explicitly reactivate the account through
the organization's approved, audited database-operations process. There is no
public account-management endpoint.

For an approved manual reactivation, confirm the account ID, expected role,
approval/change record, and current disabled state before updating. The update
must be conditional on all three values, affect exactly one row, and be
committed only after the operator verifies the target. Example template (replace
the UUID and role with values from the approved change; do not paste secrets):

```sql
BEGIN;

UPDATE public.users
SET is_active = TRUE
WHERE id = '<approved-account-uuid>'
  AND role = 'admin'
  AND is_active = FALSE;

-- Verify the affected-row count is exactly one before COMMIT; otherwise ROLLBACK.
COMMIT;
```

Use `delivery_partner` for a Delivery Partner account. Record the operator,
approval, account ID, role, timestamp, and affected-row count in the authorized
operations audit trail. Do not use the seed script as a reactivation mechanism.

## Rotate credentials safely

1. Generate a new unique password for each privileged account and place it in
   the deployment secret manager. Do not reuse the password across roles.
2. Confirm both configured accounts are active before running the seed command;
   the script intentionally refuses an inactive account and does not continue
   by reactivating it.
3. Run the seed command during an approved maintenance window. The command
   updates both active same-role accounts to the passwords currently
   configured for them.
4. Verify the accounts' role and active state, then sign in with the new
   credentials. Remove old credentials from the secret manager and any
   operator workstations according to the organization's secret-handling
   process.

The current backend has one-hour JWT access tokens and no per-account session
revocation endpoint. Password rotation alone does not revoke already-issued
tokens; account deactivation blocks protected requests immediately through the
current-account authentication middleware. Do not change `JWT_SECRET` solely to
rotate one account, since that invalidates tokens for every user.

## Verify role and active state

Run a narrowly scoped, read-only query using the account's ID or email. It
returns no password or password-hash fields:

```sql
SELECT id, email, role, is_active
FROM public.users
WHERE email = '<operator-supplied-account-email>';
```

Avoid `SELECT *` on `users`; it includes `password_hash`. Restrict database
access and redact account email addresses from public logs or screenshots.
