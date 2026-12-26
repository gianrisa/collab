import type { Connector, ModelConfig } from '../types.js';
import { ClaudeCodeConnector } from './claude-code.js';
import { DshConnector } from './dsh.js';
import { OpenAIConnector } from './openai.js';

export function createConnector(model: ModelConfig, cwd: string): Connector {
  switch (model.type) {
    case 'claude-code':
      return new ClaudeCodeConnector(model, cwd);
    case 'dsh':
      return new DshConnector(model, cwd);
    case 'openai':
      return new OpenAIConnector(model, cwd);
    default:
      throw new Error(`unknown model type: ${(model as ModelConfig).type}`);
  }
}

export { ClaudeCodeConnector, DshConnector, OpenAIConnector };
