#!/usr/bin/env bash
# scripts/setup.sh — One-time developer setup
# Usage: chmod +x scripts/setup.sh && ./scripts/setup.sh

set -euo pipefail

BOLD='\033[1m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'

echo -e "${BOLD}=== MCP Codebase Server — Setup ===${NC}\n"

# 1. Check Node.js
echo -e "${BOLD}[1/5] Checking Node.js...${NC}"
if ! command -v node &>/dev/null; then
  echo -e "${RED}✗ Node.js not found.${NC}"
  echo ""
  echo "Install Node.js 20+ via nvm (works on Mac and Linux):"
  echo "  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash"
  echo "  source ~/.bashrc  # or ~/.zshrc on Mac"
  echo "  nvm install 20 && nvm use 20"
  exit 1
fi
NODE_MAJOR=$(node --version | cut -d. -f1 | tr -d 'v')
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo -e "${RED}✗ Node.js $(node --version) — version 20+ required${NC}"
  exit 1
fi
echo -e "${GREEN}✓ Node.js $(node --version)${NC}"

# 2. Install dependencies
echo -e "\n${BOLD}[2/5] Installing dependencies...${NC}"
npm install
echo -e "${GREEN}✓ Dependencies installed${NC}"

# 3. Build TypeScript
echo -e "\n${BOLD}[3/5] Building TypeScript...${NC}"
npm run build
echo -e "${GREEN}✓ Built → dist/index.js${NC}"

# 4. Create .env from template
echo -e "\n${BOLD}[4/5] Setting up .env...${NC}"
if [ -f .env ]; then
  echo -e "${YELLOW}ℹ  .env already exists — skipping${NC}"
else
  cp .env.example .env
  echo -e "${YELLOW}⚠  Created .env — edit it and set REPO_PATH to your monorepo root${NC}"
fi

# 5. Create directories
echo -e "\n${BOLD}[5/5] Creating local directories...${NC}"
mkdir -p "$HOME/.mcp-server/audit"
echo -e "${GREEN}✓ ~/.mcp-server/audit/ ready${NC}"

echo ""
echo -e "${BOLD}=== Setup complete ===${NC}"
echo ""
echo "Next steps:"
echo "  1. Edit .env → set REPO_PATH=/path/to/your/repo"
echo "  2. Index your codebase:  REPO_PATH=/path/to/repo npm run index"
echo "  3. Configure Claude Desktop (see config/claude_desktop_config.json)"
echo "  4. Configure VS Code (see config/vscode_settings.json)"
echo "  5. Restart Claude Desktop"
echo ""
