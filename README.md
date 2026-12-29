# tenant-core

The core of a multi-tenant booking system: many clubs share one PostgreSQL database, players pay for spots in games, and one club can never see or change what belongs to another.

It is the part that is hard to get right, taken out of a larger product and rebuilt on its own: tenant isolation, spots under load, a waitlist, credit, and payment webhooks. It has no user interface, and payments go through a fake provider that takes no money.

![Output of the demo](docs/demo.png)

## Isolation in four layers

Each layer holds if the others fail, and the tests check them one at a time.

| Layer | What it does | How it is tested |
|---|---|---|
| 1. Address | The `Host` header alone picks the club. Nothing in a path, a body or another header can. | Token of club A at the address of club B gives 401. `X-Forwarded-Host` is ignored. |
| 2. Queries | Every query names its `club_id`. | A test reads the source and fails on any SQL that forgets it. The attack test runs again with layer 4 switched off. |
| 3. Keys | Foreign keys carry the club: `(club_id, game_id)`. | Rows that point at another club are refused, even for the table owner. |
| 4. Row-level security | PostgreSQL filters every table by the club of the transaction. | A query with no filter at all still sees one club. |

- Another club's id gets the same 404 as an id that does not exist.
- The attack test covers every route. Adding a route without adding it to the attack table fails the tests.
- The app checks at start-up that row-level security is forced on every table with a `club_id` and that its own role cannot bypass it. If not, `assertIsolation()` throws.

## Money and spots

- **No overbooking.** Only a payment takes a spot. The game row is locked while spots change, so 20 players who pay for 5 spots at the same moment end as 5 players and 15 on the waitlist with credit.
- **Money counts once.** Providers repeat webhooks. Event id and payment id are both unique, and they are stored in the same transaction as their effect.
- **Money is never lost.** A payment that comes late, twice or with a wrong amount becomes credit. One that fits no order is stored for a person to look at.
- **Credit is a ledger.** The balance is the sum of its lines. The application role may add lines and has no right to change or delete them.
- **Cancelling.** 24 hours or more before the game gives credit at once. Later than that, the credit comes when someone else pays for a spot.
- **The provider is called outside the transaction**, with the order id as the idempotency key, so a slow provider does not hold locks and a retry is safe.

## Run it

Needs Node.js 22 or newer and PostgreSQL 16 (the version it was tested on). Give it a role that may create databases and roles. The demo and each test file make a scratch database and drop it when they finish, so use a local server and not a production one.

```sh
npm ci
export ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
npm test
npm run demo
```

31 tests. Those on races send their requests at the same moment to a real PostgreSQL, not to a mock.

## Where to look

| File | What is there |
|---|---|
| `src/db/migrations/001_init.sql` | Tables, keys, policies and grants |
| `src/db/pool.js` | `withClub`, the only way to reach a club's data, and the start-up check |
| `src/services/registrations.js` | Spots, waitlist, cancellation, lock order |
| `src/services/payments.js` | Checkout and webhook handling |
| `src/http/app.js` | Routes and webhook signature check |
| `test/isolation.test.js` | The attack table and the test of each layer |

## What it leaves out

Sign-in for players, a card processor, refunds to a card, club sign-up, rate limits and deployment. API tokens here belong to a club's staff.

## License

MIT, see [LICENSE](LICENSE).
