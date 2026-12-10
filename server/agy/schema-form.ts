import type { InputQuestion, RequestAnswer } from '../../shared/protocol.js';
import { CodexError } from '../errors.js';
import { asRecord } from '../validators.js';

type Obj = Record<string, unknown>;
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

export const AGY_EFFORT_CONFIG_IDS: ReadonlySet<string> = new Set([
  'thought_level',
  'thinking_level',
  'thinkingLevel',
  'effort',
  'reasoning_effort',
]);

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'title',
  'description',
  'default',
  'enum',
  'enumNames',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
]);

export function parseAgyFormQuestions(params: Obj): InputQuestion[] | undefined {
  if (params.mode !== 'form') return undefined;
  const schema = asRecord(params.requestedSchema);
  if (
    schema.type !== 'object' ||
    !schema.properties ||
    typeof schema.properties !== 'object' ||
    Array.isArray(schema.properties)
  )
    return undefined;
  const properties = asRecord(schema.properties);
  const required = arr(schema.required);
  if (
    Object.keys(properties).length > 30 ||
    required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key))
  )
    return undefined;
  const questions: InputQuestion[] = [];
  for (const [id, raw] of Object.entries(properties)) {
    const prop = asRecord(raw);
    if (
      Object.keys(prop).some((key) => !SUPPORTED_SCHEMA_KEYS.has(key)) ||
      !['string', 'boolean', 'number', 'integer'].includes(str(prop.type)) ||
      prop.format === 'password' ||
      prop.writeOnly === true ||
      prop.pattern !== undefined ||
      prop.oneOf !== undefined ||
      prop.anyOf !== undefined
    )
      return undefined;
    if (
      prop.enum !== undefined &&
      (!Array.isArray(prop.enum) ||
        prop.enum.length > 50 ||
        prop.enum.some((value) => typeof value !== 'string'))
    )
      return undefined;
    const options =
      prop.type === 'boolean'
        ? [{ label: 'true' }, { label: 'false' }]
        : arr(prop.enum).map((value, index) => ({
            label: String(value),
            ...(typeof arr(prop.enumNames)[index] === 'string'
              ? { description: String(arr(prop.enumNames)[index]) }
              : {}),
          }));
    questions.push({
      id,
      question: str(prop.title, id) + (prop.description ? `\n${str(prop.description)}` : ''),
      ...(options.length ? { options } : {}),
    });
  }
  return questions;
}

export function validateAgyFormAnswers(
  requestedSchema: unknown,
  answer: RequestAnswer,
): Record<string, unknown> {
  const schema = asRecord(requestedSchema);
  const props = asRecord(schema.properties);
  const content: Obj = Object.create(null) as Obj;
  if (Object.keys(answer.answers ?? {}).some((key) => !Object.hasOwn(props, key)))
    throw new CodexError('INVALID_ANSWER', '回答包含未知问题');
  for (const [id, raw] of Object.entries(props)) {
    const prop = asRecord(raw);
    const values = answer.answers?.[id];
    if (!values?.length) {
      if (arr(schema.required).includes(id))
        throw new CodexError('INVALID_ANSWER', '请回答所有必填问题');
      continue;
    }
    if (values.length !== 1) throw new CodexError('INVALID_ANSWER', '每个问题只接受一个回答');
    const value = values[0];
    if (prop.type === 'boolean') {
      if (!['true', 'false'].includes(value))
        throw new CodexError('INVALID_ANSWER', '布尔回答格式无效');
      content[id] = value === 'true';
    } else if (prop.type === 'number' || prop.type === 'integer') {
      const number = Number(value);
      if (
        !value.trim() ||
        !Number.isFinite(number) ||
        (prop.type === 'integer' && !Number.isInteger(number)) ||
        (typeof prop.minimum === 'number' && number < prop.minimum) ||
        (typeof prop.maximum === 'number' && number > prop.maximum)
      )
        throw new CodexError('INVALID_ANSWER', '数字回答超出允许范围');
      content[id] = number;
    } else {
      if (
        (Array.isArray(prop.enum) && !prop.enum.includes(value)) ||
        (typeof prop.minLength === 'number' && value.length < prop.minLength) ||
        (typeof prop.maxLength === 'number' && value.length > prop.maxLength)
      )
        throw new CodexError('INVALID_ANSWER', '回答不符合选项或长度要求');
      content[id] = value;
    }
  }
  return content;
}
