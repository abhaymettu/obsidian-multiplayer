// Null-arm hooks for the kill suite (UNIFIED-SPEC 6.2). Production code never sets one: tests pass a mutant set
// into a constructor or factory and expect the named assertion to fail.
export type MutantName =
  | "noPathJail" | "followSymlinks" | "allowAgentProtectedPaths" | "noModeRule"
  | "allowArgvSecret" | "unredactedLogger" | "redactVersionTokens"
  | "hashOnlyGovernor" | "syncTempFiles" | "agentOriginEvents" | "noFence"
  | "noCsvFormulaGuard" | "v8RegexGrep" | "steerFromAgents" | "noDefaultIgnores" | "noFocusGuard";
export type Mutants = Partial<Record<MutantName, boolean>>;
