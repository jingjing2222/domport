"use strict";
(() => {
  // packages/client/index.js
  var unavailable = (reason) => ({ status: "unavailable", reason });
  var failed = (code) => ({ status: "failed", code });
  var own = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
  function valid(type, value) {
    switch (type.kind) {
      case "void":
        return value === void 0;
      case "null":
        return value === null;
      case "boolean":
        return typeof value === "boolean";
      case "string":
        return typeof value === "string";
      case "number":
        return Number.isFinite(value);
      case "enum":
        return type.values.includes(value);
      case "nullable":
        return value === null || valid(type.value, value);
      case "array": {
        if (!Array.isArray(value)) return false;
        for (let i = 0; i < value.length; i++) {
          const d = Object.getOwnPropertyDescriptor(value, i);
          if (!d || !own(d, "value") || !valid(type.value, d.value)) return false;
        }
        return true;
      }
      case "record": {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return false;
        if (Reflect.ownKeys(value).some((k) => !type.fields.some((f) => f.name === k))) return false;
        return type.fields.every((field) => {
          const d = Object.getOwnPropertyDescriptor(value, field.name);
          return d ? own(d, "value") && valid(field.type, d.value) : field.optional;
        });
      }
      default:
        return false;
    }
  }
  function normalize(result, type) {
    switch (result?.status) {
      case "ok":
        if (valid(type, result.value)) return { status: "ok", value: result.value };
        break;
      case "unavailable":
        if (["unsupported", "incompatible"].includes(result.reason)) return unavailable(result.reason);
        break;
      case "denied":
        if (["permission", "policy"].includes(result.reason)) return { status: "denied", reason: result.reason };
        break;
      case "cancelled":
        return { status: "cancelled" };
      case "failed":
        if (typeof result.code === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(result.code)) return failed(result.code);
        break;
    }
    return failed("domport.invalid_result");
  }
  function nativeMethod(resolve, args, result) {
    const invoke = async (...values) => {
      if (args.length !== values.length || !args.every((type, i) => valid(type, values[i]))) {
        throw new TypeError("Invalid native arguments");
      }
      try {
        const grant = resolve();
        if (grant == null) return unavailable("unsupported");
        if (typeof grant !== "function" || typeof grant.isSupported !== "function") return unavailable("incompatible");
        return normalize(await grant(...values), result);
      } catch {
        return failed("domport.native_call");
      }
    };
    invoke.isSupported = () => {
      try {
        const grant = resolve();
        return typeof grant === "function" && grant.isSupported?.() === true;
      } catch {
        return false;
      }
    };
    return Object.freeze(invoke);
  }

  // packages/haptics/index.js
  var haptics = Object.freeze({
    selectionChanged: nativeMethod(
      () => typeof __dp_domport_haptics_v1_m1 === "undefined" ? void 0 : __dp_domport_haptics_v1_m1,
      [],
      { "kind": "void" }
    )
  });

  // packages/ios/probe.js
  var probe = Object.freeze({
    ping: nativeMethod(
      () => typeof __dp_domport_ios_probe_v1_m1 === "undefined" ? void 0 : __dp_domport_ios_probe_v1_m1,
      [],
      { "kind": "string" }
    )
  });

  // packages/android/probe.js
  var probe2 = Object.freeze({
    ping: nativeMethod(
      () => typeof __dp_domport_android_probe_v1_m1 === "undefined" ? void 0 : __dp_domport_android_probe_v1_m1,
      [],
      { "kind": "string" }
    )
  });

  // contracts/fixtures/extensions.ts
  async function checkExtensions() {
    const first = haptics.selectionChanged();
    const second = haptics.selectionChanged();
    const [h1, h2, i, a] = await Promise.all([first, second, probe.ping(), probe2.ping()]);
    return { h1, h2, i, a };
  }

  // examples/web/extensions.ts
  var button = document.createElement("button");
  button.textContent = "Check extensions";
  button.style.width = "280px";
  button.style.height = "48px";
  document.body.appendChild(button);
  async function run() {
    const result = await checkExtensions();
    const { h1, h2, i, a } = result;
    button.textContent = [h1, h2, i, a].map((item) => item.status).join(" \xB7 ");
    Object.assign(globalThis, { extensionResults: result });
    return result;
  }
  button.addEventListener("click", run);
  Object.assign(globalThis, { checkExtensions: run });
})();
