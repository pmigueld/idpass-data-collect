#!/bin/bash

# Install Husky
pnpm exec husky install

# Create pre-commit hook
pnpm exec husky add .husky/pre-commit "pnpm exec lint-staged"

echo "✅ Husky pre-commit hook has been set up!"
echo "📝 The hook will check license headers on staged files before each commit."