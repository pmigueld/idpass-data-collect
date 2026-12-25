# Contributing to ID PASS DataCollect

Thank you for your interest in contributing to ID PASS DataCollect! This document provides guidelines and instructions for contributing to the project.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [Development Setup](#development-setup)
- [How to Contribute](#how-to-contribute)
- [Pull Request Process](#pull-request-process)
- [Testing](#testing)
- [Documentation](#documentation)

## Code of Conduct

This project adheres to the Contributor Covenant [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code. Please report unacceptable behavior by opening an issue on GitHub.

## Getting Started

1. Fork the repository on GitHub
2. Clone your fork locally
3. Create a new branch for your contribution
4. Make your changes
5. Push to your fork and submit a pull request

## Development Setup

### Prerequisites

- Node.js 22.x
- PostgreSQL 15+ (for backend development)
- pnpm

### Initial Setup

1. Clone the repository:

```bash
git clone https://github.com/idpass/idpass-data-collect.git
cd idpass-data-collect
```

2. Install dependencies for all modules:

```bash
# Install all dependencies (pnpm workspaces)
pnpm install

# Build datacollect library first (required by backend)
pnpm --filter @idpass/data-collect-core build
```

3. Set up environment variables:

```bash
# Copy example environment file
cp .env.example .env
# Edit .env with your local configuration
```

4. Set up the database:

```bash
# Create PostgreSQL database
createdb datacollect_dev
createdb datacollect_test
```

5. Run the development servers:

```bash
# Terminal 1 - Backend
pnpm --filter @idpass/data-collect-backend dev

# Terminal 2 - Admin
pnpm --filter @idpass/data-collect-admin dev

# Terminal 3 - Mobile (optional)
pnpm --filter @idpass/data-collect-mobile dev
```

### TypeScript toolchain

Every workspace package uses TypeScript 7 for `tsc`. The `@typescript/native` alias
installs the native compiler. The `typescript` alias supplies Microsoft's
`@typescript/typescript6` compatibility package for tools that still call the
JavaScript compiler API, including vue-tsc, ts-jest, ts-node, TypeDoc and
typescript-eslint. Dependabot skips `npm:` aliases by default, so update both
catalog entries in `pnpm-workspace.yaml` manually until these tools support the
TypeScript 7 API.

Run `pnpm -r exec tsc --version` to check the native compiler in each package.
`pnpm --dir packages/admin exec vue-tsc --version` reports the compatibility
compiler used for Vue components.

## How to Contribute

### Reporting Bugs

- Use the GitHub Issues page to report bugs
- Check if the issue already exists before creating a new one
- Include detailed steps to reproduce the issue
- Provide system information (OS, Node.js version, etc.)

### Suggesting Features

- Open a GitHub Issue with the "enhancement" label
- Clearly describe the feature and its use case
- Be open to discussion and feedback

### Code Contributions

1. **Find an Issue**: Look for issues labeled "good first issue" or "help wanted"
2. **Discuss**: Comment on the issue to discuss your approach
3. **Implement**: Include tests for the behavior you change
4. **Document**: Update documentation as needed
5. **Test**: Ensure all tests pass locally
6. **Submit**: Create a pull request

## Pull Request Process

1. **Branch Naming**: Use descriptive branch names:

   - `feature/add-user-export`
   - `fix/sync-timeout-issue`
   - `docs/update-api-reference`

2. **Commit Messages**: Follow conventional commits:

   ```
   feat: add user export functionality
   fix: resolve sync timeout issue
   docs: update API reference for v2
   ```

3. **PR Description**: Include:

   - What changes were made
   - Why these changes were made
   - Any breaking changes
   - Related issue numbers

4. **Code Review**:

   - Address reviewer feedback promptly
   - Keep discussions professional and constructive

5. **Merging**: PRs will be merged after:
   - All CI checks pass
   - Code review approval
   - No merge conflicts

## Testing

Run the scripts in the root `package.json` before opening a pull request. Add coverage for the behavior you change.

## Documentation

### README Updates

- Update README.md when adding new features
- Keep examples up to date
- Add new dependencies to setup instructions

### API Documentation

- Document all REST endpoints
- Include request/response examples
- Note any breaking changes

## Questions?

If you have questions about contributing, please:

1. Check existing documentation
2. Search closed issues
3. Ask in an open issue
4. Contact the maintainers

Thank you for contributing to ID PASS DataCollect!
