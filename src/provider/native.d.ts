declare module "*web-genui.mjs" {
  export default function register(api: { registerTool: (definition: import("./tools.ts").Tool) => void }): void;
}
declare module "*web-send-file.mjs" {
  export default function register(api: { registerTool: (definition: import("./tools.ts").Tool) => void }, env: NodeJS.ProcessEnv): void;
}
