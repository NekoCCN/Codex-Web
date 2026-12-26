import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";

export type Dialog = {
  frame: WireObject;
  reply: (answer: WireObject) => WireObject;
};

const invalid = () => new WebError(400, "invalid_answer", "回答与当前 Codex 请求不符，请重新检查。");
const privateField = /password|passphrase|api.?key|secret|access.?token|private.?key|authorization|credential|密码|密钥|验证码/iu;
const privateInput = (row: WireObject) => row.private || row.privateInput || row.secret || row.isSecret ||
  row.writeOnly || row.format === "password";
const safeId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(id) && !Object.hasOwn(Object.prototype, id);

function answers(value: unknown): string[] {
  const answer = record(value);
  return [...array(answer.selected).map(str), str(answer.text).trim()].filter(Boolean);
}

function questions(params: WireObject): Dialog | undefined {
  const rows = array(params.questions).map(record);
  if (!rows.length || rows.length > 40 || new Set(rows.map(row => row.id)).size !== rows.length) return;
  const publicRows = [];
  for (const row of rows) {
    if (privateInput(row) || !safeId(row.id) ||
        privateField.test(row.id) || privateField.test(str(row.header)) || privateField.test(str(row.question)) ||
        str(row.header).length > 2000 || str(row.question).length > 12000) return;
    const rawOptions = array(row.options).map(record);
    if (rawOptions.some(option => privateInput(option) || privateField.test(str(option.label)) || privateField.test(str(option.description)))) return;
    const options = rawOptions.map(option => pick(option, ["label", "description"]));
    if (options.length > 40 || options.some(option => !str(option.label) || str(option.label).length > 2000 ||
      str(option.description).length > 12000)) return;
    publicRows.push({ ...pick(row, ["id", "header", "question"]), options });
  }
  return {
    frame: { method: "question", questions: publicRows, waitForAnswer: params.isBlocking !== false,
      ...(typeof params.autoResolutionMs === "number" && params.autoResolutionMs > 0 ? { remainingMs: params.autoResolutionMs } : {}) },
    reply: answer => {
      if (answer.cancelled) return { answers: {} };
      const entries = Object.entries(record(answer.answers));
      if (entries.some(([id]) => !rows.some(row => row.id === id))) throw invalid();
      const result = new Map<string, { answers: string[] }>();
      for (const row of rows) {
        const id = str(row.id);
        const selected = record(answer.answers)[id];
        if (array(record(selected).selected).some(item => !array(row.options).some(o => record(o).label === item))) throw invalid();
        const values = answers(selected);
        if (result.size === 0 && str(answer.comment)) values.push(str(answer.comment));
        if (values.length) result.set(id, { answers: values });
      }
      if (!result.size) throw invalid();
      return { answers: Object.fromEntries(result) };
    },
  };
}

const cancelMcp = { action: "cancel", content: null, _meta: null };

function mcpForm(params: WireObject): Dialog | undefined {
  const schema = record(params.requestedSchema);
  const message = str(params.message);
  if (params.mode !== "form" || schema.type !== "object" || privateInput(schema) ||
      !message.trim() || message.length > 12000 || privateField.test(message)) return;
  const fields = Object.entries(record(schema.properties));
  if (fields.length > 40 || array(schema.required).some(id => !Object.hasOwn(record(schema.properties), str(id)))) return;
  if (!fields.length) return {
    frame: { method: "confirm", title: str(params.serverName), message: str(params.message) },
    reply: answer => answer.cancelled ? cancelMcp :
      { action: answer.confirmed ? "accept" : "decline", content: answer.confirmed ? {} : null, _meta: null },
  };
  const questions: WireObject[] = [];
  const parsers = new Map<string, (values: string[]) => unknown>();
  for (const [id, raw] of fields) {
    const rule = record(raw);
    const multiSelect = rule.type === "array";
    const spec = multiSelect ? record(rule.items) : rule;
    if (!safeId(id) || privateInput(rule) || privateInput(spec) || array(spec.oneOf ?? spec.anyOf).map(record).some(privateInput) ||
        privateField.test([id, rule.title, rule.description, spec.title, spec.description].join(" ")) ||
        !["string", "integer", "number", "boolean"].includes(str(spec.type))) return;
    const options = spec.type === "boolean" ? ["true", "false"] :
      array(spec.enum).length ? array(spec.enum).map(str) : array(spec.oneOf ?? spec.anyOf).map(option => str(record(option).const));
    if (options.length > 40 || options.some(label => !label || label.length > 2000 || privateField.test(label)) || (multiSelect && !options.length)) return;
    const required = array(schema.required).includes(id);
    const question = [questions.length ? "" : str(params.message), str(rule.description)].filter(Boolean).join("\n");
    if (question.length > 12000) return;
    questions.push({ id, header: (str(rule.title) || id).slice(0, 1998) + (required ? " *" : ""),
      question, multiSelect, options: options.map(label => ({ label })) });
    parsers.set(id, values => {
      if (!values.length) {
        if (required) throw invalid();
        return;
      }
      if (options.length && values.some(value => !options.includes(value))) throw invalid();
      if (multiSelect) {
        if (values.length < Number(rule.minItems ?? 0) || values.length > Number(rule.maxItems ?? 40) ||
            new Set(values).size !== values.length) throw invalid();
        return values;
      }
      if (values.length !== 1) throw invalid();
      const [value] = values;
      if (rule.type === "boolean") return value === "true";
      if (rule.type === "string") {
        if (value.length < Number(rule.minLength ?? 0) || value.length > Number(rule.maxLength ?? 12000)) throw invalid();
        return value;
      }
      const number = Number(value);
      if (!Number.isFinite(number) || (rule.type === "integer" && !Number.isSafeInteger(number)) ||
          number < Number(rule.minimum ?? -Infinity) || number > Number(rule.maximum ?? Infinity)) throw invalid();
      return number;
    });
  }
  return {
    frame: { method: "question", questions, waitForAnswer: true, raisedBy: str(params.serverName) },
    reply: answer => {
      if (answer.cancelled) return cancelMcp;
      if (Object.keys(record(answer.answers)).some(key => !parsers.has(key))) throw invalid();
      const content = Object.fromEntries([...parsers].flatMap(([key, parse]) => {
        const value = parse(answers(record(answer.answers)[key]));
        return value === undefined ? [] : [[key, value]];
      }));
      return { action: "accept", content, _meta: null };
    },
  };
}

export function makeDialog(method: string, params: WireObject, pendingItem?: WireObject): Dialog | undefined {
  if (privateInput(params)) return;
  if (method === "item/tool/requestUserInput") return questions(params);
  if (method === "mcpServer/elicitation/request") return mcpForm(params);
  const permissions = method === "item/permissions/requestApproval";
  const file = method === "item/fileChange/requestApproval";
  if (!file && !permissions && method !== "item/commandExecution/requestApproval") return;
  const profile = permissions ? Object.fromEntries(Object.entries(pick(params.permissions, ["fileSystem", "network"])).filter(([, value]) => value != null)) : undefined;
  const command = str(params.command ?? pendingItem?.command);
  if (file && !str(params.grantRoot) && !array(pendingItem?.changes).some(change => str(record(change).path))) return;
  if (!permissions && !file && !command.trim() && !str(record(params.networkApprovalContext).host)) return;
  const title = file ? "Codex · 修改文件" : permissions ? "Codex · 申请权限" : "Codex · 运行命令";
  const message = [str(params.reason), str(params.cwd), command, str(params.grantRoot),
    params.networkApprovalContext && JSON.stringify(params.networkApprovalContext),
    params.additionalPermissions && JSON.stringify(params.additionalPermissions),
    profile && JSON.stringify(profile),
    ...(file ? array(pendingItem?.changes).map(record).map(change => [str(change.path), str(change.diff)].join("\n")) : []),
  ].filter(Boolean).join("\n\n");
  // Never display an approval for an invisible or truncated operation.
  if (!message || message.length > 128 * 1024 || /[\u0000\u001b\u202a-\u202e\u2066-\u2069]/u.test(message) ||
      (permissions && !Object.keys(profile ?? {}).length)) return;
  const allowed = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "decline", "cancel"];
  const choices = new Map<string, string>();
  if (allowed.includes("accept")) choices.set("Allow once", "accept");
  if (allowed.includes("acceptForSession") && params.kind !== "humanCommand" && !permissions) {
    choices.set("Allow for session", "acceptForSession");
  }
  if (allowed.includes("decline")) choices.set("Deny", "decline");
  else if (allowed.includes("cancel")) choices.set("Deny", "cancel");
  if (!choices.size) return;
  const select = choices.size !== 2 || !choices.has("Allow once") || !choices.has("Deny");
  return {
    frame: { title, message, ...(select ? { method: "select", options: [...choices.keys()] } : { method: "confirm" }) },
    reply: answer => {
      if (select ? (!answer.cancelled && !choices.has(str(answer.value))) :
          (!answer.cancelled && typeof answer.confirmed !== "boolean")) throw invalid();
      const decision = answer.cancelled ? (allowed.includes("cancel") ? "cancel" : "decline") :
        select ? choices.get(str(answer.value)) : answer.confirmed ? "accept" : choices.get("Deny");
      if (permissions) return { permissions: decision === "accept" ? profile : {}, scope: "turn" };
      return { decision };
    },
  };
}

export function decline(method: string): WireObject | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval": return { decision: "cancel" };
    case "item/permissions/requestApproval": return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput": return { answers: {} };
    case "mcpServer/elicitation/request": return cancelMcp;
    case "applyPatchApproval": case "execCommandApproval": return { decision: "abort" };
  }
}
