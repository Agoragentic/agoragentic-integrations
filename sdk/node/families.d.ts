export type FamilyControl = 'pause' | 'resume' | 'approve' | 'release' | 'retire' | 'revoke';
export type FamilyTool = 'spawn' | 'manage' | 'finish' | 'read';
export type FamilyProposal =
  | { action: 'read'; scope: string }
  | { action: 'spawn'; goal: string; tools: FamilyTool[]; scopes: string[]; dailyUnits: number;
      requestId?: string; delaySeconds?: number; intervalSeconds?: number }
  | { action: 'wait' }
  | { action: 'revise'; target: string; goal: string }
  | { action: 'pause' | 'resume' | 'retire' | 'revoke'; target: string }
  | { action: 'finish'; report: string; evidence: Array<{ scope: string; quote: string }> };

export interface FamilyClient {
  capabilities(): Promise<Record<string, unknown>>;
  list(): Promise<{ families: Array<{ rootId: string; goal: string; state: string }> }>;
  inspect(rootId: string): Promise<Record<string, unknown>>;
  control(rootId: string, target: string, action: FamilyControl): Promise<Record<string, unknown>>;
  propose(rootId: string, revision: number, proposal: FamilyProposal): Promise<{ id: string; state: string }>;
}
export function createFamilyClient(config: { token: string; port?: number }): FamilyClient;
