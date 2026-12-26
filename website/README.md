# Documentation Website

This website is built using [Docusaurus](https://docusaurus.io/), a modern static website generator.

## Installation

This package is part of the ID PASS DataCollect monorepo. Install dependencies from the workspace root:

```bash
# From workspace root
pnpm install
```

## Local Development

Start the development server:

```bash
# From workspace root
pnpm dev:docs

# Or from this directory
pnpm dev
```

This command starts a local development server on port 3001. Most changes are reflected live without having to restart the server.

## Build

Build the documentation site:

```bash
# From workspace root
pnpm build:docs

# Or from this directory
pnpm build
```

This command generates static content into the `build` directory and can be served using any static content hosting service.

The build process automatically:
1. Generates API documentation from OpenAPI spec
2. Generates TypeDoc documentation from TypeScript source
3. Builds the Docusaurus site

## Deployment

The documentation site is deployed automatically to **Cloudflare Pages** via `.github/workflows/deploy-website-cfpages.yml` on pushes to the configured release branch.

## Scripts

- `pnpm generate-api-docs` - Generate API documentation from OpenAPI spec
- `pnpm generate-postman-collection` - Generate Postman collection from OpenAPI spec
- `pnpm update-typedoc` - Update TypeDoc documentation
- `pnpm clear-api-docs` - Clear generated API documentation

## Documentation Structure

- `docs/` - Markdown documentation files
- `static/api/` - Generated API documentation and Postman collections
- `scripts/` - Documentation generation scripts
