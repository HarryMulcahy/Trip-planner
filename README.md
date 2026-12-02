# Trip Planner

Trip planning app with a social side: multiple trips per user (e.g. one with your partner, one with friends), per-trip group chat, itinerary with prices and cost splitting, net balances and simplified settle-up suggestions, and an experimental trip worthiness score.

## Run

Requires Node.js >= 22.5 (uses the built-in `node:sqlite`). No dependencies to install.

```
npm start
```

Then open http://localhost:3000 (set `PORT` to change the port).

## Features

- Username/password auth (scrypt-hashed, bearer-token sessions)
- Trips with members (add friends by username), each trip has its own group chat
- Itinerary items: activity/hotel/transport/food with date, time, price, payer, per-item split, and an ease-of-access rating
- Expenses: net balance per member + simplified "who pays whom" settlements
- Worthiness: experimental 0-100 score blending activity count, ease of access, and cost per activity (weights in `WORTHINESS` in `server.js`)

## API

All endpoints under `/api`, auth via `Authorization: Bearer <token>`:
`register`, `login`, `logout`, `me`, `trips` (GET/POST), `trips/:id`, `trips/:id/members`, `trips/:id/chat`, `trips/:id/itinerary`, `trips/:id/expenses`, `trips/:id/worthiness`.
