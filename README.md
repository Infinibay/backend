<p align="center">
  <a href="https://www.infinibay.net">
    <img src="./docs/assets/banner.png" alt="Infinibay Backend — GraphQL API & Orchestration Plane" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/Infinibay/backend/releases/tag/v0.27.6"><img src="https://img.shields.io/badge/Release-v0.27.6-6366f1?style=flat-square" alt="Release v0.27.6" /></a>
  <img src="https://img.shields.io/badge/API-Apollo%20Server%205-311c87?style=flat-square" alt="Apollo Server 5" />
  <img src="https://img.shields.io/badge/Database-PostgreSQL%2017%20%C2%B7%20Prisma-336791?style=flat-square" alt="PostgreSQL 17 and Prisma" />
  <img src="https://img.shields.io/badge/Tests-2%2C233%20PASS-10b981?style=flat-square" alt="2233 Tests Passing" />
  <a href="https://github.com/Infinibay/Infinibay"><img src="https://img.shields.io/badge/Part%20of-Infinibay%20v0.1.8-0284c7?style=flat-square" alt="Part of Infinibay" /></a>
  <img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-334155?style=flat-square" alt="License AGPL-3.0" />
</p>

# Infinibay Backend (`@infinibay/backend`)

GraphQL API and orchestration plane for [Infinibay](https://github.com/Infinibay/Infinibay) — driving VM lifecycles, unattended Windows/Linux installations, multi-vendor GPU pools, zero-trust `nftables` firewalls, RBAC/LDAP identity, hash-verified audit logs, and multi-node high availability.

```mermaid
flowchart LR
  UI["Harbor Studio / /workspace<br/>& InfiniGPU Client"] --> API["Apollo Server 5 + Express 5<br/>GraphQL · Socket.io · JWT/HMAC"]
  API --> DB["PostgreSQL 17<br/>Prisma 6 · Hash-Chained Audit Log"]
  API --> CORE["@infinibay/core<br/>Hyperion KVM · QEMU · nftables"]
  API --> GPU["GPU Stack<br/>Helios vGPU · InfiniGPU Host"]
  API --> AGENT["InfiniService Guest Agent<br/>HyperBus AF_VSOCK + HMAC-SHA256"]
```

**Important:** This component is deployed automatically as part of the containerized Docker Compose stack in [github.com/Infinibay/Infinibay](https://github.com/Infinibay/Infinibay).

## Tech Stack

- **Runtime:** Node.js 22+
- **API:** Apollo Server 5 (GraphQL) + Express 5
- **Database:** PostgreSQL 17 (via Prisma 6)
- **Virtualization Engine:** **Infinibay Core** (`@infinibay/core` — **Hyperion KVM** default + QEMU/KVM support)
- **Shared GPU & Streaming:** **Helios** (`helios-host` multi-vendor Vulkan/CUDA) + **InfiniGPU** (`infinigpu-host` 60 FPS streamer)
- **Guest Agent:** **InfiniService** over **HyperBus** (`AF_VSOCK` / VirtIO-serial) with end-to-end **HMAC-SHA256** authentication
- **Real-time:** Socket.io & `graphql-ws`

## Installation & Deployment

Infinibay Backend is deployed automatically as part of the complete Infinibay stack via Docker Compose:

```bash
git clone https://github.com/Infinibay/Infinibay
cd Infinibay
./infinibay-init.sh --prod --gpu
```

For local development with hot reload:

```bash
./dev.sh start
```

See the [Infinibay repository](https://github.com/Infinibay/Infinibay) for full production, HA, and GPU deployment documentation.

## Development

### Prerequisites
- Node.js 22+
- PostgreSQL 17
- Linux KVM (`/dev/kvm`) + `nftables`
- Sibling `../core` (`@infinibay/core`) built via `npm run build`

### Local Setup
```bash
npm install
cp .env.example .env
# Edit .env with your database credentials and INFINIBAY_* settings

# Run migrations & seed
npm run db:migrate
npm run db:seed

# Start development server
npm run dev
```

### Key Commands
- `npm run dev` — Start development server with hot reload
- `npm run build` — Compile backend (`tsc && tsc-alias`) + HA compute agent (`tsconfig.agent.json`)
- `npm run db:migrate` — Run Prisma migrations
- `npm run db:seed` — Seed database with initial data
- `SKIP_TEST_DB=1 npm run test:unit` — Run hermetic Jest unit test suite (`2,091` tests)
- `npm run preflight` — Run production preflight checks

## GraphQL API

The API is available at `http://localhost:4000/graphql` when running.

- Schema: [app/schema.graphql](./app/schema.graphql)
- Resolvers: [app/graphql/resolvers/](./app/graphql/resolvers/)
- Services: [app/services/](./app/services/)

## License

AGPL-3.0-or-later — see [LICENSE](./LICENSE).

## Links

- [Infinibay Website](https://www.infinibay.net)
- [Infinibay Platform (Docker Compose & Docs)](https://github.com/Infinibay/Infinibay)
- [Infinibay Core](https://github.com/Infinibay/core)
- [Hyperion KVM VMM](https://github.com/Infinibay/hyperion)
- [Helios Shared vGPU](https://github.com/Infinibay/helios)
- [InfiniGPU & Infinibay Client](https://github.com/Infinibay/infinigpu)
- [Infinibay Agent (`InfiniService`)](https://github.com/Infinibay/agent)
- [Infinibay Web (Harbor Studio)](https://github.com/Infinibay/frontend)
