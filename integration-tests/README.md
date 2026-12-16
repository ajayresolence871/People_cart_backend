# Checkout PostgreSQL integration tests

The integration runner only targets an existing, dedicated disposable PostgreSQL
database. It never creates or resets a database.

1. Provision an empty test database whose name ends in `_test` or `-test`.
2. Set `DATABASE_URL_TEST` locally to that database. Do not commit the URL or
   share its credentials.
3. Mark that database as disposable by setting its PostgreSQL database comment
   to `people-cart:disposable-test-database`. For example, when connected
   directly to the dedicated test database, run:

   ```sql
   COMMENT ON DATABASE people_cart_test
   IS 'people-cart:disposable-test-database';
   ```

4. Run `npm run test:integration:checkout`. The runner checks the URL, confirms
   the database comment, applies existing migrations with `prisma migrate
   deploy`, and then runs the integration tests.

The runner refuses to continue when `DATABASE_URL_TEST` is missing, does not
identify a PostgreSQL test database, points to the same host/port/database as
`DATABASE_URL`, or lacks the disposable-database comment.
