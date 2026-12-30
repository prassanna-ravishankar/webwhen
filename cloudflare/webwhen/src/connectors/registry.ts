// Supported toolkits and their Composio resource ids: connectors/registry.py,
// value for value (it holds dev ids until a per-env seed lands).

export interface Toolkit {
  slug: string;
  displayName: string;
  description: string;
  authConfigId: string;
  mcpServerId: string;
  allowedTools: string[];
}

export const TOOLKITS: readonly Toolkit[] = [
  {
    slug: "notion",
    displayName: "Notion",
    description: "Lets the agent read pages and databases in your Notion workspace.",
    authConfigId: "ac_aVNdb5ddTSeA",
    mcpServerId: "75ecf389-87f9-4144-b30d-a0da5e1d9859",
    allowedTools: ["NOTION_SEARCH_NOTION_PAGE", "NOTION_FETCH_DATA"],
  },
  {
    slug: "linear",
    displayName: "Linear",
    description: "Lets the agent read issues, projects, and cycles from Linear.",
    authConfigId: "ac_C7CBThcBOWDZ",
    mcpServerId: "d894d6f0-fddb-49fa-8a9c-5c50562981c4",
    allowedTools: ["LINEAR_GET_ALL_LINEAR_TEAMS", "LINEAR_GET_CYCLES_BY_TEAM_ID", "LINEAR_GET_CURRENT_USER"],
  },
  {
    slug: "github",
    displayName: "GitHub",
    description: "Lets the agent read issues, PRs, and repository metadata from GitHub.",
    authConfigId: "ac_zQFL3t2n4nGx",
    mcpServerId: "429a6a2a-af16-4774-bebe-7e4e1d4d7f57",
    allowedTools: ["GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", "GITHUB_LIST_REPOSITORY_ISSUES", "GITHUB_GET_A_PULL_REQUEST"],
  },
];

export const getToolkit = (slug: string): Toolkit | undefined => TOOLKITS.find((t) => t.slug === slug);
