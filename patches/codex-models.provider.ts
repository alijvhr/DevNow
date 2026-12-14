import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import TOML from '@iarna/toml';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';
import { createCodexProcessEnv, resolveCodexCli } from './codex-cli.js';

/** Curated Codex catalog shipped as immutable CloudCLI defaults. */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  // Chats run the bundled `@openai/codex` CLI (or the user's own Codex when it
  // is newer), which takes model metadata from its own bundled catalog
  // (`codex debug models --bundled`), from a slug-prefix match against that
  // catalog, or from OpenAI's refreshed catalog. Keep this last-resort list
  // limited to exact slugs that have shipped in Codex's bundled catalog.
  OPTIONS: [
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-sol',
      label: 'GPT-6.1 Sol',
      description: 'Latest workhorse model for coding and everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Workhorse model for coding and everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Latest frontier agentic coding model.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Fast and affordable agentic coding model.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Frontier model for complex coding, research, and real-world work.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'gpt-5.6-sol',
};

const execFileAsync = promisify(execFile);

function parseNativeModels(raw: string): ProviderModelOption[] {
  const catalog = readObjectRecord(JSON.parse(raw));
  if (!Array.isArray(catalog?.models)) return [];

  return catalog.models.flatMap((entry: unknown) => {
    const model = readObjectRecord(entry);
    const value = readOptionalString(model?.slug);
    if (!model || !value || model.visibility !== 'list') return [];
    const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
    const values = levels.flatMap((entry: unknown) => {
      const level = readObjectRecord(entry);
      const value = readOptionalString(level?.effort);
      return value ? [{ value, description: readOptionalString(level?.description) }] : [];
    });
    const defaultEffort = readOptionalString(model.default_reasoning_level);
    return [{
      value,
      label: readOptionalString(model.display_name) ?? value,
      description: readOptionalString(model.description),
      ...(values.length ? { effort: { default: defaultEffort, values } } : {}),
    }];
  });
}

async function readConfiguredModel(): Promise<string | undefined> {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const raw = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
    return readOptionalString(readObjectRecord(TOML.parse(raw))?.model);
  } catch {
    return undefined;
  }
}

export class CodexProviderModels implements IProviderModels {
  private cached?: { expiresAt: number; catalog: Promise<ProviderModelsDefinition> };

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (!this.cached || Date.now() >= this.cached.expiresAt) {
      this.cached = { expiresAt: Date.now() + 60_000, catalog: this.discoverModels() };
    }
    return this.cached.catalog;
  }

  private async discoverModels(): Promise<ProviderModelsDefinition> {
    const cli = resolveCodexCli();
    if (!cli) return CODEX_PREDEFINED_MODELS;

    const [options, configuredModel] = await Promise.all([
      this.readNativeOptions(cli),
      readConfiguredModel(),
    ]);
    if (!options.length) return CODEX_PREDEFINED_MODELS;
    const defaultModel = options.find(({ value }) => value === configuredModel)
      ?? options.find(({ value }) => value === CODEX_PREDEFINED_MODELS.DEFAULT)
      ?? options[0];
    return { OPTIONS: options, DEFAULT: defaultModel.value };
  }

  private async readNativeOptions(cli: NonNullable<ReturnType<typeof resolveCodexCli>>): Promise<ProviderModelOption[]> {
    const env = createCodexProcessEnv(cli);
    for (const catalogArgs of [[], ['--bundled']]) {
      try {
        const { stdout } = await execFileAsync(cli.command, [...cli.commandArgs, 'debug', 'models', ...catalogArgs], {
          env,
          timeout: 3000,
          maxBuffer: 8 * 1024 * 1024,
        });
        const options = parseNativeModels(stdout);
        if (options.length) return options;
      } catch {
        // An unavailable refresh or an older CLI can still use a local catalog.
      }
    }
    return [];
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    const model = await readConfiguredModel();
    return model ? { model } : buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
