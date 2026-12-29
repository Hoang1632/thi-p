import invitationSchema from "../contract/invitation.schema.json";

type JsonSchema = {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  format?: string;
};

/**
 * Zero-eval JSON Schema (Draft 2020-12 subset) validator safe inside Cloudflare Workers (no new Function).
 */
export function validateAgainstJsonSchema(
  schema: JsonSchema,
  data: unknown,
  path = "$",
): string[] {
  const errors: string[] = [];

  if (schema.const !== undefined && data !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(data)) {
    errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(data)}`);
    return errors;
  }

  if (schema.type) {
    const actualType = Array.isArray(data)
      ? "array"
      : data === null
        ? "null"
        : typeof data === "number" && Number.isInteger(data)
          ? "integer"
          : typeof data;

    if (schema.type === "number" && (actualType === "integer" || actualType === "number")) {
      // valid
    } else if (schema.type !== actualType) {
      errors.push(`${path}: expected type ${schema.type}, got ${actualType}`);
      return errors;
    }
  }

  if (typeof data === "string") {
    if (schema.minLength !== undefined && data.length < schema.minLength) {
      errors.push(`${path}: string length ${data.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && data.length > schema.maxLength) {
      errors.push(`${path}: string length ${data.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(data)) {
      errors.push(`${path}: string "${data}" does not match pattern ${schema.pattern}`);
    }
    if (schema.format === "uri") {
      try {
        new URL(data);
      } catch {
        errors.push(`${path}: invalid uri format "${data}"`);
      }
    }
    if (schema.format === "date-time") {
      if (Number.isNaN(Date.parse(data)) || !data.includes("T")) {
        errors.push(`${path}: invalid date-time format "${data}"`);
      }
    }
  }

  if (typeof data === "number") {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`${path}: number ${data} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`${path}: number ${data} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(data)) {
    if (schema.minItems !== undefined && data.length < schema.minItems) {
      errors.push(`${path}: array length ${data.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && data.length > schema.maxItems) {
      errors.push(`${path}: array length ${data.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      data.forEach((item, idx) => {
        errors.push(...validateAgainstJsonSchema(schema.items!, item, `${path}[${idx}]`));
      });
    }
  }

  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in obj) || obj[reqKey] === undefined) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }

    const definedProps = schema.properties ?? {};
    for (const [key, value] of Object.entries(obj)) {
      if (key in definedProps) {
        errors.push(...validateAgainstJsonSchema(definedProps[key]!, value, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected additional property "${key}"`);
      } else if (typeof schema.additionalProperties === "object") {
        errors.push(
          ...validateAgainstJsonSchema(schema.additionalProperties, value, `${path}.${key}`),
        );
      }
    }
  }

  return errors;
}

export function isValidLocalDatetime(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] !== undefined ? Number(m[6]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;

  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function validatePublicInvitationDtoContract(dto: unknown): string[] {
  return validateAgainstJsonSchema(invitationSchema as JsonSchema, dto);
}
