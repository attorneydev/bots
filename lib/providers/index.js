// Provider adapter registry. The persisted selection names a provider instance; the
// catalog maps that instance to a driver, and this module resolves the executable
// adapter for that driver. Raw vendor protocols stay inside each adapter.
import { DEFAULT_PROVIDER_ID, SUPPORTED_DRIVERS, providerInstance, publicCatalog } from '../providers.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as broker from './broker.js';

// Drivers that may launch a unit. Only a driver listed in SUPPORTED_DRIVERS (lib/providers.js)
// and exported here can execute; an adapter without the plan's credential isolation and
// preset enforcement never enters this map.
const ADAPTERS = new Map([[claude.driver, claude], [broker.driver, broker]]);
// Normalization-only adapters. Reachable from tests with inert fixtures, never from a run.
const PROTOTYPES = new Map([[codex.driver, codex]]);

export function adapterForDriver(driver) {
  if (!SUPPORTED_DRIVERS.has(driver)) return null;
  const a = ADAPTERS.get(driver);
  return a && a.executable === true ? a : null;
}

export function prototypeForDriver(driver) {
  return PROTOTYPES.get(driver) ?? null;
}

// Catalog-less resolution used by unit tests and legacy records: the default provider id is
// the Claude driver, any other id must name a known driver itself (still gated by SUPPORTED_DRIVERS).
function driverFor(providerId, catalog) {
  if (catalog) return providerInstance(catalog, providerId)?.driver ?? null;
  if (providerId === DEFAULT_PROVIDER_ID) return 'claude';
  if (ADAPTERS.has(providerId) || PROTOTYPES.has(providerId)) return providerId;
  return null;
}

// The adapter that may execute a persisted selection, or null when its driver is not
// enabled (alternate providers remain disabled until Task 2's isolation checks pass).
export function executableAdapter(selection, catalog = null) {
  const providerId = selection?.providerId ?? DEFAULT_PROVIDER_ID;
  const driver = driverFor(providerId, catalog);
  return driver ? adapterForDriver(driver) : null;
}

export function executableAdapterForRun(run, catalog = null) {
  return executableAdapter(run?.selection ?? { providerId: DEFAULT_PROVIDER_ID }, catalog);
}

// Parser/outcome adapter for reading an already-recorded stream. Legacy records have no
// selection and resolve to Claude, matching their stored protocol.
export function streamAdapterForRun(run, catalog = null) {
  const recorded = ADAPTERS.get(run?.driver);
  if (recorded) return recorded;
  return executableAdapterForRun(run, catalog)
    ?? (run?.selection?.providerId && run.selection.providerId !== DEFAULT_PROVIDER_ID ? null : ADAPTERS.get('claude'));
}

// Browser-safe availability for the catalog: distinguishes a disabled provider from an
// enabled one whose driver or local CLI is not executable. No paths or credentials leak.
export function availability(provider, cfg) {
  if (!provider || provider.enabled !== true) return { status: provider?.blockedReason ?? 'disabled' };
  const adapter = adapterForDriver(provider.driver);
  if (!adapter) return { status: 'unsupported_driver' };
  if (typeof adapter.probe === 'function') {
    const r = adapter.probe({ cfg, provider });
    if (r && r.status) return r;
  }
  return { status: 'ready' };
}

// The public catalog entries plus availability status for operator APIs. Launch config
// and credential paths stay out, like publicCatalog itself.
export function catalogView(catalog, cfg) {
  return publicCatalog(catalog).map(p => ({ ...p, ...availability(providerInstance(catalog, p.id), cfg),
    presets: adapterForDriver(p.driver)?.presetsFor?.(providerInstance(catalog, p.id))
      ?? [...(adapterForDriver(p.driver)?.presets ?? [])] }));
}
