const esbuild = require('esbuild');
const path = require('node:path');

const watch = process.argv.includes('--watch');
const sharedOptions = {
  absWorkingDir: __dirname,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: true,
  minify: !watch,
  logLevel: 'info'
};

const builds = [
  { ...sharedOptions, entryPoints: [path.join(__dirname, 'src', 'extension.ts')], outfile: path.join(__dirname, 'dist', 'extension.js'), external: ['vscode'] },
  { ...sharedOptions, entryPoints: [path.join(__dirname, 'src', 'mcp', 'mcp-server-entry.ts')], outfile: path.join(__dirname, 'dist', 'mcp-server-entry.js'), external: [] },
  { ...sharedOptions, entryPoints: [path.join(__dirname, 'src', 'performance', 'benchmark-entry.ts')], outfile: path.join(__dirname, 'dist', 'performance-benchmark.js'), external: ['vscode'] }
];

if (watch) {
  Promise.all(builds.map((options) => esbuild.context(options).then((context) => context.watch()))).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
} else {
  Promise.all(builds.map((options) => esbuild.build(options))).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
