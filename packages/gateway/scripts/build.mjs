import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import ts from "typescript"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")

const filesWithExtension = (directory, extension) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    return entry.isDirectory() ? filesWithExtension(path, extension) : entry.name.endsWith(extension) ? [path] : []
  })

rmSync(resolve(packageRoot, "dist"), { recursive: true, force: true })
const declarationResult = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
  cwd: packageRoot,
  stdio: "inherit"
})
if (declarationResult.status !== 0) process.exit(declarationResult.status ?? 1)

// A CommonJS declaration cannot directly re-export the ESM-only Sync types
// under Node16 resolution. Reference the ESM declarations in type positions
// and merge each namespace's type members with its runtime value. This keeps
// both Sync.SyncProtocol.Scope and Sync.SyncProtocol.covers available.
const esm = resolve(packageRoot, "dist/esm")
const declarations = filesWithExtension(esm, ".d.ts")
const program = ts.createProgram(declarations, { module: ts.ModuleKind.NodeNext, types: [] })
const checker = program.getTypeChecker()

const typeMembers = (module, path = "ESM") => {
  const lines = []
  for (const entry of checker.getExportsOfModule(module)) {
    const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry
    const name = entry.name
    const target = `${path}.${name}`
    if (path === "ESM" && symbol.flags & ts.SymbolFlags.Value) {
      lines.push(`export declare const ${name}: typeof ${target};`)
    }
    if (symbol.flags & ts.SymbolFlags.Type) {
      if (symbol.declarations?.some((declaration) => declaration.typeParameters?.length)) {
        throw new Error(`CommonJS declaration for ${target} must forward its type parameters`)
      }
      lines.push(`export type ${name} = ${target};`)
    }
    if (symbol.flags & ts.SymbolFlags.Namespace) {
      const members = typeMembers(symbol, target)
      if (members) lines.push(`export namespace ${name} {\n${members}\n}`)
    }
  }
  return lines.join("\n")
}

for (const file of declarations) {
  const destination = resolve(packageRoot, "dist/cjs", relative(esm, file))
  const source = relative(dirname(destination), file).split(sep).join("/").replace(/\.d\.ts$/, ".js")
  const module = checker.getSymbolAtLocation(program.getSourceFile(file))
  const header = `import type * as ESM from "${source}" with { "resolution-mode": "import" };`
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, `${header}\n${typeMembers(module)}\n`)
}

await build({
  entryPoints: filesWithExtension(resolve(packageRoot, "src"), ".ts"),
  outbase: resolve(packageRoot, "src"),
  outdir: resolve(packageRoot, "dist/cjs"),
  format: "cjs",
  bundle: false,
  platform: "neutral",
  target: "es2022",
  sourcemap: true
})

for (const file of filesWithExtension(resolve(packageRoot, "dist/cjs"), ".js")) {
  const source = readFileSync(file, "utf8")
  writeFileSync(
    file,
    source.replace(
      /(require\(["'](?:\.\.?\/)[^"']+)\.ts(["']\))/g,
      "$1.js$2"
    )
  )
}

mkdirSync(resolve(packageRoot, "dist/cjs"), { recursive: true })
writeFileSync(resolve(packageRoot, "dist/cjs/package.json"), '{\n  "type": "commonjs"\n}\n')
