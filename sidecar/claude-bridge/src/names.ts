export const SERVER_NAME = "artex";
export const MODEL_PREFIX = `mcp__${SERVER_NAME}__`;

// Denied by name as a second layer behind `tools: []`; a test flags SDK built-ins missing here.
export const CLI_BUILTIN_TOOLS: readonly string[] = [
  "Agent", "Artifact", "AskUserQuestion", "Bash", "ClaudeDesign", "CronCreate", "CronDelete", "CronList", "Edit",
  "EndConversation", "EnterPlanMode", "EnterWorktree", "ExitPlanMode", "ExitWorktree", "Glob", "Grep", "ListAgents",
  "ListMcpResourcesTool", "LSP", "Monitor", "NotebookEdit", "OfferChromeSetup", "PowerShell", "Projects", "propose_skills",
  "PushNotification", "Read", "ReadMcpResourceDirTool", "ReadMcpResourceTool", "ReadNotifications", "RemoteTrigger",
  "ReportFindings", "ScheduleWakeup", "SendFeedback", "SendMessage", "SendUserFile", "SendUserMessage", "SetGoal",
  "ShareOnboardingGuide", "ShowOnboardingRolePicker", "Skill", "SubagentHandback", "TaskCreate", "TaskGet", "TaskList",
  "TaskStop", "TaskUpdate", "TodoWrite", "ToolSearch", "WaitForMcpServers", "WebFetch", "WebSearch", "Workflow", "Write",
  "Task", "KillShell", "KillBash", "ListPeers", "Brief", "ListMcpResources", "ReadMcpResource", "ReadMcpResourceDir", "ProposeGoal",
];

export function mcpSafeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export class ToolNameMap {
  private readonly byModelName = new Map<string, string>();
  readonly collisions: string[] = [];

  constructor(hostNames: string[]) {
    for (const n of hostNames) {
      const m = this.modelName(n);
      const prev = this.byModelName.get(m);
      if (prev !== undefined && prev !== n) this.collisions.push(`${prev} / ${n}`);
      else this.byModelName.set(m, n);
    }
  }

  has(modelName: string): boolean {
    return this.byModelName.has(modelName);
  }

  modelName(hostName: string): string {
    return MODEL_PREFIX + mcpSafeName(hostName);
  }

  hostName(modelName: string): string {
    const known = this.byModelName.get(modelName);
    if (known !== undefined) return known;
    return modelName.startsWith(MODEL_PREFIX) ? modelName.slice(MODEL_PREFIX.length) : modelName;
  }
}
