# Infinibay Backend (`@infinibay/backend`)

GraphQL API and orchestration backend for [Infinibay](https://github.com/infinibay/infinibay), a self-hosted virtual desktop (VDI) platform designed for simplicity.

## Overview

This repository contains the backend API server for **Infinibay**. It provides a GraphQL and HTTP interface for managing virtual machines, networks, storage, high availability, user authentication, and guest telemetry through **Infinibay Core** (`@infinibay/core`) and **Infinibay Agent**.

**Important:** This is a component of the Infinibay platform and is deployed as part of the containerized Docker Compose stack in [github.com/infinibay/infinibay](https://github.com/infinibay/infinibay).

## Tech Stack

- **Runtime:** Node.js 22+
- **API:** Apollo Server 5 (GraphQL) + Express 5
- **Database:** PostgreSQL (via Prisma 6)
- **Virtualization Engine:** **Infinibay Core** (`@infinibay/core` — native QEMU/KVM + QMP orchestration)
- **Guest Agent:** **Infinibay Agent** (over VirtIO serial `org.infinibay.agent`)
- **GPU Streaming:** **InfiniGPU** (`infinigpu-host` + Infinibay Client)
- **Real-time:** Socket.io & `graphql-ws`

## Installation & Deployment

Infinibay Backend is deployed automatically as part of the complete Infinibay stack via Docker Compose:

```bash
git clone https://github.com/infinibay/infinibay
cd infinibay
./infinibay-init.sh --prod
```

For local development with hot reload:

```bash
./dev.sh start
```

See the [Infinibay repository](https://github.com/infinibay/infinibay) for full production, HA, and GPU deployment documentation.

## Development

### Prerequisites
- Node.js 22+
- PostgreSQL 16+
- QEMU/KVM + nftables (on Linux hosts)
- Sibling `../core` (`@infinibay/core`) built via `npm run build`

### Local Setup
```bash
npm install
cp .env.example .env
# Edit .env with your database credentials and INFINIBAY_* settings

# Run migrations
npm run db:migrate

# Seed database
npm run db:seed

# Start development server
npm run dev
```

### Key Commands
- `npm run dev` — Start development server with hot reload
- `npm run build` — Compile TypeScript (`tsc && tsc-alias`)
- `npm run db:migrate` — Run Prisma migrations
- `npm run db:seed` — Seed database with initial data
- `npm test` — Run Jest test suite
- `npm run preflight` — Run production preflight checks

## GraphQL API

The API is available at `http://localhost:4000/graphql` when running.

- Schema: [app/schema.graphql](./app/schema.graphql)
- Resolvers: [app/graphql/resolvers/](./app/graphql/resolvers/)
- Services: [app/services/](./app/services/)

## License

AGPL-3.0-or-later — see [LICENSE](./LICENSE).

## Links

- [Infinibay Website](https://infinibay.net)
- [Infinibay Platform (Docker Compose & Docs)](https://github.com/infinibay/infinibay)
- [Infinibay Core](https://github.com/infinibay/core)
- [Infinibay Agent](https://github.com/infinibay/agent)
- [InfiniGPU & Infinibay Client](https://github.com/infinibay/infinigpu)
- [Infinibay Web (Frontend)](https://github.com/infinibay/frontend)
