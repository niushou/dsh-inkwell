/**
 * 子代理 provider 能力探测（宿主无关、防御式多路径探测）。
 *
 * 版本矩阵（已核实）：DSH 0.3.0-rc.4 / 0.3.0-rc.5 仍有 SubagentStartRequest.outputSchema；
 * 0.4.0-rc.1 / 0.4.0-rc.2 才移除。无论版本如何，只有宿主明确声明 capabilities.outputSchema === true
 * 时才向 startActivation 传原生 outputSchema。
 */

function safeGet(fn) {
  try { return fn(); } catch { return undefined; }
}

export function resolveSubagentCapabilities(ctxOrSubagents, providerName = 'spawn') {
  const s = ctxOrSubagents && ctxOrSubagents.subagents && typeof ctxOrSubagents.subagents === 'object'
    ? ctxOrSubagents.subagents
    : ctxOrSubagents;
  if (!s || typeof s !== 'object') return { outputSchema: false };

  const sources = [];
  const pushSource = (val) => { if (val && typeof val === 'object') sources.push(val); };

  pushSource(safeGet(() => s.getCapabilities(providerName)));
  pushSource(safeGet(() => s.capabilitiesOf(providerName)));

  const provider = safeGet(() => s.getProvider && s.getProvider(providerName));
  if (provider && typeof provider === 'object') {
    pushSource(provider.capabilities);
    pushSource(provider);
  }

  const providers = s.providers;
  if (providers && typeof providers === 'object') {
    if (providers instanceof Map) {
      const entry = providers.get(providerName);
      if (entry) {
        pushSource(entry.capabilities);
        pushSource(entry);
      }
    } else if (Array.isArray(providers)) {
      const entry = providers.find((p) => p && (p.name === providerName || p.id === providerName));
      if (entry) {
        pushSource(entry.capabilities);
        pushSource(entry);
      }
    } else if (providers[providerName]) {
      pushSource(providers[providerName].capabilities);
      pushSource(providers[providerName]);
    }
  }

  const caps = s.capabilities;
  if (caps && typeof caps === 'object') {
    if (caps[providerName] && typeof caps[providerName] === 'object') pushSource(caps[providerName]);
    pushSource(caps);
  }
  pushSource(safeGet(() => provider && provider.capabilities));
  pushSource(s);

  const merged = {};
  for (const src of sources) {
    if (src.outputSchema !== undefined) merged.outputSchema = src.outputSchema === true;
    for (const [k, v] of Object.entries(src)) {
      if (merged[k] === undefined) merged[k] = v;
    }
  }
  merged.outputSchema = merged.outputSchema === true;
  return merged;
}

export function supportsOutputSchema(ctxOrSubagents, providerName = 'spawn') {
  return resolveSubagentCapabilities(ctxOrSubagents, providerName).outputSchema === true;
}
