/**
 * The five validation layers of system design §4. Layers 1–3 are pure and run
 * here (`validateImport`). Layers 4 and 5 need I/O, so they run elsewhere; the
 * catalog records where, so every check row can be traced to its layer.
 */
export const VALIDATION_LAYERS = {
  1: {
    name: 'envelope',
    runsIn: '@lekvero/glo-client (schema, status, date) + @lekvero/validation (unknown keys)',
  },
  2: { name: 'structural', runsIn: '@lekvero/validation' },
  3: { name: 'semantic', runsIn: '@lekvero/validation' },
  4: { name: 'cross_source', runsIn: '@lekvero/worker evidence (GLO checker sample)' },
  5: { name: 'temporal', runsIn: '@lekvero/db recordImport (correction candidate)' },
} as const;

export type ValidationLayer = keyof typeof VALIDATION_LAYERS;
export type LayerName = (typeof VALIDATION_LAYERS)[ValidationLayer]['name'];

export const layerName = (layer: ValidationLayer): LayerName => VALIDATION_LAYERS[layer].name;
