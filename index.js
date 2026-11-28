// ---- lib/hq-schema.js ----
const { defineProfile, HQError, cloneJSON, canonical, makeDefaults, validateValue, applyBatch } = (() => {
// P1: host-neutral JSON schema and whole-batch validation. No defaults on load.
class HQError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new HQError(code, message); };
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
function assertJSON(value, depth = 0) {
  if (depth > 32) fail('INVALID_JSON', 'JSON nesting exceeds 32');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) fail('INVALID_JSON', 'Expected plain finite JSON');
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (typeof key !== 'string' || forbidden.has(key)) fail('INVALID_JSON', 'Unsafe JSON key');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !('value' in descriptor)) fail('INVALID_JSON', 'Expected enumerable data properties');
    assertJSON(descriptor.value, depth + 1);
  }
  if (Array.isArray(value) && Object.keys(value).length !== value.length) fail('INVALID_JSON', 'Sparse or decorated array');
}
function cloneJSON(value) { assertJSON(value); return JSON.parse(JSON.stringify(value)); }
function canonical(value) {
  assertJSON(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
function exactKeys(value, keys) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || canonical(Object.keys(value).sort()) !== canonical([...keys].sort())) fail('INVALID_SHAPE', 'Unexpected or missing keys');
}
function pathParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 512 || /~(?![01])/u.test(path)) fail('INVALID_PATH', 'Expected JSON pointer');
  const parts = path.slice(1).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (parts.some(p => !p || forbidden.has(p))) fail('INVALID_PATH', 'Unsafe or empty path segment');
  return parts;
}
function validateValue(value, schema) {
  if (value === null && schema.nullable) return;
  if (schema.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object') fail('INVALID_STATE', 'Expected object');
    exactKeys(value, Object.keys(schema.properties));
    for (const [key, child] of Object.entries(schema.properties)) validateValue(value[key], child);
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? 1000)) fail('INVALID_STATE', 'Invalid array');
    for (const item of value) validateValue(item, schema.items);
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length > (schema.maxLength ?? 2000)) fail('INVALID_STATE', 'Invalid string');
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.integer && !Number.isSafeInteger(value)) || value < (schema.min ?? -Infinity) || value > (schema.max ?? Infinity)) fail('INVALID_STATE', 'Invalid number');
      if (value !== 0 && schema.minNonzero !== undefined && value < schema.minNonzero) fail('INVALID_STATE', 'Number below nonzero minimum');
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') fail('INVALID_STATE', 'Expected boolean');
  } else fail('INVALID_SCHEMA', 'Unknown schema type');
  if (schema.enum && !schema.enum.includes(value)) fail('INVALID_STATE', 'Invalid enum');
}
function makeDefaults(schema) {
  if (Object.hasOwn(schema, 'prefault')) return cloneJSON(schema.prefault);
  if (schema.type === 'object') return Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, makeDefaults(s)]));
  fail('INVALID_SCHEMA', 'Every leaf needs an explicit prefault');
}
function defineProfile(profile) {
  if (!profile || typeof profile.id !== 'string' || !profile.id || typeof profile.version !== 'string' || !profile.version) fail('INVALID_SCHEMA', 'Profile identity required');
  const copy = cloneJSON(profile);
  const inspect = node => {
    if (node.type === 'object') for (const child of Object.values(node.properties)) inspect(child);
    else {
      if (!Array.isArray(node.writers) || node.writers.some(w => !['user','model','system'].includes(w))) fail('INVALID_SCHEMA', 'Leaf writers required');
      if (!Object.hasOwn(node, 'prefault')) fail('INVALID_SCHEMA', 'Leaf prefault required');
      if (node.type === 'array') validateValue(node.prefault, node);
    }
  };
  inspect(copy.schema);
  validateValue(makeDefaults(copy.schema), copy.schema);
  const freeze = v => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
  return freeze(copy);
}
function applyBatch(state, ops, profile, actor, maxOps = 40) {
  if (!['user','model','system'].includes(actor)) fail('INVALID_ACTOR', 'Unknown writer');
  if (!Array.isArray(ops) || ops.length > maxOps) fail('INVALID_BATCH', 'Operation limit exceeded or not an array');
  const next = cloneJSON(state);
  for (const operation of ops) {
    exactKeys(operation, ['op','path','value']);
    if (!['set','replace','delta','add','remove'].includes(operation.op)) fail('INVALID_OP', 'Unknown operation');
    const parts = pathParts(operation.path);
    let node = profile.schema, parent = next;
    for (const part of parts.slice(0, -1)) {
      if (node.type !== 'object' || !Object.hasOwn(node.properties, part)) fail('INVALID_PATH', 'Unregistered container');
      node = node.properties[part]; parent = parent[part];
    }
    const key = parts.at(-1);
    if (node.type !== 'object' || !Object.hasOwn(node.properties, key)) fail('INVALID_PATH', 'Unregistered leaf');
    node = node.properties[key];
    // Containers are never writable; arrays are registered atomic leaves.
    if (node.type === 'object') fail('PARENT_WRITE', 'Replace registered leaves individually');
    if (!node.writers.includes(actor)) fail('WRITE_FORBIDDEN', 'Writer does not own this field');
    if (operation.op === 'set' || operation.op === 'replace') parent[key] = cloneJSON(operation.value);
    else if (operation.op === 'delta') {
      if (node.type !== 'number' || typeof operation.value !== 'number' || !Number.isFinite(operation.value) || typeof parent[key] !== 'number') fail('INVALID_OP', 'Delta requires known numeric operands');
      parent[key] += operation.value;
    } else {
      if (node.type !== 'array') fail('INVALID_OP', 'Add/remove requires registered array leaf');
      validateValue(operation.value, node.items);
      if (operation.op === 'add') parent[key].push(cloneJSON(operation.value));
      else {
        const index = parent[key].findIndex(item => canonical(item) === canonical(operation.value));
        if (index < 0) fail('INVALID_OP', 'Remove target missing');
        parent[key].splice(index, 1);
      }
    }
    validateValue(parent[key], node);
  }
  validateValue(next, profile.schema);
  return next;
}

return { defineProfile, HQError, cloneJSON, canonical, makeDefaults, validateValue, applyBatch };
})();

// ---- lib/profiles/black-queen-p2.js ----
const { MODULE_TABS, BODY_PART_SPECS, CLOTHES_SLOT_SPECS, FETISH_LEVEL_THRESHOLDS, BEHAVIOR_TO_FETISH_RULES, PRESET_FETISH_CATALOG, PARTNER_SPECIES_GROUPS, SEX_STAT_SPECS, SEX_HISTORY_SPECS, BEAST_WIFE_BRANCH_IDS, BLACK_QUEEN_P2 } = (() => {


const MODULE_TABS = Object.freeze([
  Object.freeze({ id: 'role', label: '角色', group: 'core' }),
  Object.freeze({ id: 'body', label: '肉体', group: 'core' }),
  Object.freeze({ id: 'perspective', label: '透视图', group: 'visual' }),
  Object.freeze({ id: 'clothes', label: '衣饰', group: 'core' }),
  Object.freeze({ id: 'social', label: '社交', group: 'world' }),
  Object.freeze({ id: 'fetish_exp', label: '性癖与经验', group: 'erotic' }),
  Object.freeze({ id: 'skills_titles', label: '技能与称号', group: 'progression' }),
  Object.freeze({ id: 'shop', label: '商店', group: 'system' }),
  Object.freeze({ id: 'system', label: '系统', group: 'system' }),
  Object.freeze({ id: 'settings', label: '设置', group: 'system' }),
  Object.freeze({ id: 'records', label: '记录', group: 'system' }),
]);

const PARTNER_SPECIES_GROUPS = Object.freeze(['人形生物', '动物', '虫类', '触手', '魔物']);

const SEX_STAT_SPECS = Object.freeze([
  '高潮次数', '性交次数', '中出次数', '出轨性交次数', '虫姦次数', '兽姦次数',
  '出产次数', '堕胎次数', '出产性交次数', '堕胎性交次数',
]);

const SEX_HISTORY_SPECS = Object.freeze([
  '接吻', '性交', '后庭', '手交', '口交', '乳交',
  '足交', '精浴', '颜射', '吞精', '中出', '后庭中出',
]);

const BEAST_WIFE_BRANCH_IDS = Object.freeze(['dog_wife', 'horse_wife']);

const BODY_PART_SPECS = Object.freeze([
  Object.freeze({ key: '口穴', label: '口穴', kind: 'standard' }),
  Object.freeze({ key: '小穴', label: '小穴', kind: 'standard' }),
  Object.freeze({ key: '阴唇', label: '阴唇', kind: 'labia' }),
  Object.freeze({ key: '阴蒂', label: '阴蒂', kind: 'standard' }),
  Object.freeze({ key: '尿道', label: '尿道', kind: 'standard' }),
  Object.freeze({ key: '乳头', label: '乳头', kind: 'standard' }),
  Object.freeze({ key: '菊穴', label: '菊穴', kind: 'standard' }),
]);

const CLOTHES_SLOT_SPECS = Object.freeze({
  服装: ['发型', '胸罩', '上衣', '内裤', '下装', '袜子', '鞋子'],
  饰品: ['头部', '脖颈', '左臂', '右臂', '腰部', '左腿', '右腿'],
  穿孔: ['耳朵', '鼻子', '嘴唇', '舌头', '左乳头', '右乳头', '肚脐', '阴蒂', '尿道', '左阴唇', '右阴唇', '肛门'],
  玩具: ['鼻孔', '口腔', '耳道', '左胸', '右胸', '双手', '双腿', '阴蒂', '尿道', '小穴', '肛门'],
});

// ERA-style cumulative thresholds for LV0..LV5
const FETISH_LEVEL_THRESHOLDS = Object.freeze([0, 20, 60, 140, 280, 500]);

const BEHAVIOR_TO_FETISH_RULES = Object.freeze([
  Object.freeze({ sourceKey: '口交', expPerCount: 15, fetishKeywords: ['口交', '深喉', '侍奉'] }),
  Object.freeze({ sourceKey: '小穴性交', expPerCount: 15, fetishKeywords: ['性交', '内射', '服从', '榨取'] }),
  Object.freeze({ sourceKey: '肛交', expPerCount: 20, fetishKeywords: ['肛交', '后穴', '扩张'] }),
  Object.freeze({ sourceKey: '乳交', expPerCount: 15, fetishKeywords: ['乳交', '胸部'] }),
  Object.freeze({ sourceKey: '足交', expPerCount: 15, fetishKeywords: ['足交', '足控'] }),
  Object.freeze({ sourceKey: '中出次数', isTopStat: true, expPerCount: 20, fetishKeywords: ['内射', '子宫', '孕'] }),
  Object.freeze({ sourceKey: '出轨性交次数', isTopStat: true, expPerCount: 16, fetishKeywords: ['出轨', '背德', '偷情', '公开场合'] }),
  Object.freeze({ sourceKey: '虫姦次数', isTopStat: true, expPerCount: 25, fetishKeywords: ['异种', '虫', '产卵'] }),
  Object.freeze({ sourceKey: '兽姦次数', isTopStat: true, expPerCount: 25, fetishKeywords: ['异种', '兽'] }),
  Object.freeze({ sourceKey: '出产性交次数', isTopStat: true, expPerCount: 24, fetishKeywords: ['出产', '临产', '分娩', '产道'] }),
  Object.freeze({ sourceKey: '堕胎性交次数', isTopStat: true, expPerCount: 26, fetishKeywords: ['堕胎', '禁忌', '堕落'] }),
  Object.freeze({ sourceKey: '高跟丝袜穿戴', expPerCount: 12, fetishKeywords: ['高跟', '丝袜', '足控', '踩踏'] }),
  Object.freeze({ sourceKey: '乳孔与塞具锁死', expPerCount: 15, fetishKeywords: ['穿孔', '塞具', '乳头', '乳穴'] }),
  Object.freeze({ sourceKey: '黑桃与体格反差', expPerCount: 15, fetishKeywords: ['黑桃', '体格', '媚黑', 'QOS'] }),
  Object.freeze({ sourceKey: '纯爱深情互动', expPerCount: 14, fetishKeywords: ['纯爱', '痴迷', '独占'] }),
  Object.freeze({ sourceKey: '触手魔装共生', expPerCount: 18, fetishKeywords: ['触手', '魔装', '共生', '史莱姆'] }),
]);

// Curated K01 (Modern) & F06 (Fantasy) preset fetish dictionary
const PRESET_FETISH_CATALOG = Object.freeze([
  Object.freeze({ id: 'k01-heels-nylon', 名称: '高跟与丝袜恋物', 类别: '恋物/日常', 来源包: 'K01 现代', 关联行为: ['足交', '高跟丝袜穿戴'], 描述: '极细跟高跟与半透丝袜带来的脚踝束缚感、摩擦声与被注视时的战栗。' }),
  Object.freeze({ id: 'k01-pierce-plug', 名称: '穿孔与塞具依赖', 类别: '器具/改造', 来源包: 'K01 现代', 关联行为: ['肛交', '乳孔与塞具锁死'], 描述: '习惯乳头塞、阴环与肛塞持续存在于衣服之下的沉重充实感。' }),
  Object.freeze({ id: 'k01-qos-size', 名称: '黑桃与体格崇拜', 类别: '心理/崇拜', 来源包: 'K01 现代', 关联行为: ['小穴性交', '黑桃与体格反差'], 描述: '面对悬殊体格与粗大维度压迫时的敬畏迷恋、腰侧印记发热感。' }),
  Object.freeze({ id: 'k01-pure-obsession', 名称: '纯爱痴迷与独占欲', 类别: '情感/纯爱', 来源包: 'K01 现代', 关联行为: ['纯爱深情互动', '中出次数'], 描述: '对唯一爱人的呼吸、体味与彻底占有产生强烈渴求（高淫乱而不误加堕落）。' }),
  Object.freeze({ id: 'k01-gaze-cam', 名称: '公开拍摄与网络视线', 类别: '精神/露出', 来源包: 'K01 现代', 关联行为: ['公开场合', '出轨性交次数'], 描述: '在茶水间偷窥、暗网镜框与多人打量边缘强撑镇定却私处潮涌。' }),
  Object.freeze({ id: 'k01-beast-tame', 名称: '兽交与畜牧驯服', 类别: '特殊/异种', 来源包: 'K01 现代', 关联行为: ['兽姦次数'], 描述: '记住犬科锁结或马科压迫后的灼热驯服秩序与体液气味。' }),
  Object.freeze({ id: 'f06-tentacle-armor', 名称: '触手与魔装共生', 类别: '幻想/共生', 来源包: 'F06 幻想', 关联行为: ['触手魔装共生'], 描述: '微凉魔装触须贴合肌肤与乳孔带来的长期敏感调教与战力共鸣。' }),
  Object.freeze({ id: 'f06-slime-seal', 名称: '史莱姆包覆与魔力汲取', 类别: '幻想/魔物', 来源包: 'F06 幻想', 关联行为: ['触手魔装共生', '虫姦次数'], 描述: '半透明黏液膜裹住全身并渗入内腔带来的失重酥麻与魔力透支。' }),
  Object.freeze({ id: 'f06-sacred-break', 名称: '圣职破戒与忏悔反差', 类别: '幻想/心理', 来源包: 'F06 幻想', 关联行为: ['出轨性交次数'], 描述: '在圣洁礼服与神圣职责底下暗藏情欲开关、祈祷时压抑喘息的背德感。' }),
]);

const str = (prefault = '', writers = ['user', 'model'], maxLength = 2000) => ({
  type: 'string',
  prefault,
  writers,
  maxLength,
});
const numField = (prefault = 0, { writers = ['user', 'system'], integer = false, min = -99999, max = 99999, minNonzero } = {}) => ({
  type: 'number',
  prefault,
  writers,
  integer,
  min,
  max,
  ...(minNonzero !== undefined ? { minNonzero } : {}),
});
const boolField = (prefault = false, writers = ['user', 'model', 'system']) => ({
  type: 'boolean',
  prefault,
  writers,
});
const strArray = (writers = ['user', 'model'], maxItems = 100) => ({
  type: 'array',
  items: { type: 'string', maxLength: 300 },
  maxItems,
  prefault: [],
  writers,
});
const slotObject = (keys, writers = ['user', 'model']) => ({
  type: 'object',
  properties: Object.fromEntries(keys.map((k) => [k, str('无', writers, 200)])),
});

const BLACK_QUEEN_P2 = defineProfile({
  id: 'black-queen-p2',
  version: '2',
  schema: {
    type: 'object',
    properties: {
      宿主: {
        type: 'object',
        properties: {
          姓名: str(''),
          性别: { type: 'string', enum: ['未定', '男', '女', '双性', '其他'], prefault: '未定', writers: ['user', 'model'] },
          年龄: numField(0, { writers: ['user'], integer: true, min: 0, minNonzero: 18, max: 99999 }),
          种族: str('人类', ['user', 'model', 'system'], 80),
          体质细节: str('', ['user', 'model', 'system'], 300),
          身份: str(''),
          职业状态: {
            type: 'object',
            properties: {
              表侧职业: str('', ['user', 'model', 'system'], 120),
              里侧职业: str('', ['user', 'model', 'system'], 120),
              当前锚点状态: { type: 'string', enum: ['日常', '执勤', '变身'], prefault: '日常', writers: ['user', 'model', 'system'] },
              职业阶段: str('', ['user', 'model', 'system'], 80),
            },
          },
          等级: numField(1, { writers: ['user', 'system'], integer: true, min: 1, max: 99 }),
          体力: numField(60, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
          魔力: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
          精神: numField(45, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
          战力: {
            type: 'object',
            properties: {
              基础强度: numField(60, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 300 }),
              爆发充能: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 100 }),
              战斗姿态: str('非战斗', ['user', 'model', 'system'], 30),
            },
          },
          外貌: str(''),
          内心: str(''),
          拥有物品: strArray(['user', 'system']),
          身体: {
            type: 'object',
            properties: {
              敏感度: numField(20, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
              身体变化: str('无', ['user', 'model', 'system']),
              身体数据: {
                type: 'object',
                properties: {
                  体型: str('未记录'),
                  性器官: str('未记录'),
                  腹部: str('平坦'),
                  描述: str('未记录'),
                  基础: {
                    type: 'object',
                    properties: {
                      身高: numField(165, { writers: ['user'], min: 100, max: 250 }),
                      体重: numField(50, { writers: ['user'], min: 25, max: 250 }),
                      罩杯: str('B', ['user'], 10),
                      胸围: numField(82, { writers: ['user'], min: 40, max: 200 }),
                      腰围: numField(60, { writers: ['user'], min: 30, max: 200 }),
                      臀围: numField(86, { writers: ['user'], min: 40, max: 220 }),
                      腹围: numField(68, { writers: ['user'], min: 30, max: 220 }),
                    },
                  },
                  修正: {
                    type: 'object',
                    properties: {
                      体重: numField(0, { writers: ['user', 'system'] }),
                      罩杯: numField(0, { writers: ['user', 'system'], integer: true, min: -10, max: 20 }),
                      胸围: numField(0, { writers: ['user', 'system'] }),
                      腰围: numField(0, { writers: ['user', 'system'] }),
                      臀围: numField(0, { writers: ['user', 'system'] }),
                      腹围: numField(0, { writers: ['user', 'system'] }),
                      内容物重量: numField(0, { writers: ['user', 'system'], min: 0 }),
                      内容物腹围: numField(0, { writers: ['user', 'system'], min: 0 }),
                    },
                  },
                },
              },
              子宫: {
                type: 'object',
                properties: {
                  阶段: str('未孕', ['user', 'model', 'system']),
                  开发度: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
                  容量: numField(500, { writers: ['user', 'system'], min: 5, max: 20000 }),
                  当前内容量: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 20000 }),
                  内容物重量: numField(0, { writers: ['user', 'system'], min: 0, max: 100 }),
                  液体色: str('#c97a95', ['user', 'system'], 30),
                  宫口状态: str('闭合', ['user', 'model', 'system']),
                  描述: str('未开发', ['user', 'model']),
                },
              },
              催眠: {
                type: 'array',
                maxItems: 40,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    层级: { type: 'string', enum: ['低阶', '中阶', '高阶'], prefault: '低阶', writers: ['user', 'model', 'system'] },
                    类型: str('暗示', ['user', 'model', 'system'], 40),
                    媒介: str('', ['user', 'model', 'system'], 120),
                    词条名: str('', ['user', 'model', 'system'], 100),
                    激发口令: str('', ['user', 'model', 'system'], 160),
                    强度: numField(20, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 100 }),
                    内容: str('', ['user', 'model', 'system'], 800),
                    持续: str('待观察', ['user', 'model', 'system'], 80),
                    解除条件: str('', ['user', 'model', 'system'], 200),
                    描述: str('', ['user', 'model', 'system'], 600),
                  },
                },
              },
            },
          },
          衣饰: {
            type: 'object',
            properties: {
              整体: str(''),
              服装: slotObject(CLOTHES_SLOT_SPECS.服装),
              饰品: slotObject(CLOTHES_SLOT_SPECS.饰品),
              穿孔: slotObject(CLOTHES_SLOT_SPECS.穿孔),
              玩具: slotObject(CLOTHES_SLOT_SPECS.玩具),
            },
          },
          社交: {
            type: 'object',
            properties: {
              人物列表: {
                type: 'array',
                maxItems: 100,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    人物: str('', ['user', 'model', 'system'], 80),
                    身份: str('', ['user', 'model'], 120),
                    重要度: { type: 'string', enum: ['核心', '重要', '阶段'], prefault: '重要', writers: ['user', 'model'] },
                    在场: boolField(false, ['user', 'model', 'system']),
                    锁定: boolField(false, ['user', 'system']),
                    好感: numField(0, { writers: ['user', 'model'], min: -100, max: 100 }),
                    支配: numField(0, { writers: ['user', 'model'], min: -100, max: 100 }),
                    疑虑: numField(0, { writers: ['user', 'model'], min: 0, max: 100 }),
                    描述: str('', ['user', 'model'], 1000),
                  },
                },
              },
              人物图鉴扩展: {
                type: 'array',
                maxItems: 100,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    人物id: str('', ['user', 'model', 'system'], 80),
                    种族: str('人类', ['user', 'model', 'system'], 60),
                    里身份: str('', ['user', 'model', 'system'], 120),
                    外貌: str('', ['user', 'model', 'system'], 400),
                    性格口癖: str('', ['user', 'model', 'system'], 300),
                    关系阶段: str('初识', ['user', 'model', 'system'], 60),
                    关键事件: {
                      type: 'array',
                      maxItems: 30,
                      prefault: [],
                      writers: ['user', 'model', 'system'],
                      items: {
                        type: 'object',
                        properties: {
                          时间: str('', ['user', 'model', 'system'], 40),
                          事件: str('', ['user', 'model', 'system'], 300),
                          影响: str('', ['user', 'model', 'system'], 200),
                        },
                      },
                    },
                  },
                },
              },
              风评: {
                type: 'object',
                properties: {
                  表世界: {
                    type: 'object',
                    properties: {
                      总体评价: str('未形成明显公众认知。'),
                      身份标签: str('普通人'),
                      曝光度: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
                      维度: {
                        type: 'object',
                        properties: {
                          职场与学校: str('未记录'),
                          家庭亲友: str('未记录'),
                          公众日常: str('未记录'),
                        },
                      },
                    },
                  },
                  里世界: {
                    type: 'object',
                    properties: {
                      总体评价: str('尚未在地下与暗网流传。'),
                      暗面代号: str('未传开'),
                      知名度: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
                      维度: {
                        type: 'object',
                        properties: {
                          网络暗面: str('未记录'),
                          地下圈子: str('未记录'),
                          异种与特殊传闻: str('未记录'),
                        },
                      },
                    },
                  },
                  掉马风险: numField(0, { writers: ['user', 'model', 'system'], min: 0, max: 100 }),
                  关联线索: str('暂无表里暴露线索。'),
                },
              },
            },
          },
          性癖: {
            type: 'object',
            properties: {
              列表: {
                type: 'array',
                maxItems: 80,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    名称: str('', ['user', 'model', 'system'], 80),
                    类别: str('综合', ['user', 'model', 'system'], 40),
                    等级: numField(0, { writers: ['user', 'system'], integer: true, min: 0, max: 5 }),
                    经验: numField(0, { writers: ['user', 'system'], min: 0, max: 99999 }),
                    关联行为: strArray(['user', 'model', 'system'], 20),
                    描述: str('', ['user', 'model'], 600),
                  },
                },
              },
              觉醒切片: {
                type: 'array',
                maxItems: 80,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    性癖名: str('', ['user', 'model', 'system'], 80),
                    觉醒癖好: str('', ['user', 'model', 'system'], 200),
                    日常态: str('', ['user', 'model', 'system'], 200),
                    执勤战斗态: str('', ['user', 'model', 'system'], 200),
                    亲密态: str('', ['user', 'model', 'system'], 200),
                  },
                },
              },
            },
          },
          性经验: {
            type: 'object',
            properties: {
              人数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              高潮次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              性交次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              中出次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              出轨性交次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              虫姦次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              兽姦次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              出产次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              堕胎次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              出产性交次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              堕胎性交次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
              统计项: {
                type: 'array',
                maxItems: 60,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 60),
                    名称: str('', ['user', 'model', 'system'], 60),
                    次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
                    单位: str('次', ['user', 'model', 'system'], 16),
                    说明: str('', ['user', 'model'], 300),
                  },
                },
              },
              体内精液累计: {
                type: 'array',
                maxItems: 30,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 60),
                    部位: str('', ['user', 'model', 'system'], 40),
                    总量ml: numField(0, { writers: ['user', 'model', 'system'], min: 0 }),
                    物种来源: strArray(['user', 'model', 'system'], 30),
                  },
                },
              },
              关系物种: {
                type: 'array',
                maxItems: 20,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    类别: { type: 'string', enum: ['人形生物', '动物', '虫类', '触手', '魔物'], prefault: '人形生物', writers: ['user', 'model', 'system'] },
                    次数: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0 }),
                    物种描述: str('', ['user', 'model', 'system'], 600),
                  },
                },
              },
              性履历: {
                type: 'array',
                maxItems: 60,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 60),
                    行为: str('', ['user', 'model', 'system'], 40),
                    第一次: {
                      type: 'object',
                      properties: {
                        地点: str('', ['user', 'model'], 120),
                        对象: str('', ['user', 'model'], 120),
                        部位: str('', ['user', 'model'], 120),
                        描述: str('', ['user', 'model'], 400),
                      },
                    },
                    最近: {
                      type: 'object',
                      properties: {
                        地点: str('', ['user', 'model'], 120),
                        对象: str('', ['user', 'model'], 120),
                        部位: str('', ['user', 'model'], 120),
                        描述: str('', ['user', 'model'], 400),
                      },
                    },
                  },
                },
              },
            },
          },
          技能与称号: {
            type: 'object',
            properties: {
              常规技能: {
                type: 'array',
                maxItems: 80,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    名称: str('', ['user', 'model', 'system'], 80),
                    等级: str('Lv.1 初窥', ['user', 'model', 'system'], 40),
                    类别: str('生活', ['user', 'model'], 40),
                    描述: str('', ['user', 'model'], 600),
                  },
                },
              },
              色情技能: {
                type: 'array',
                maxItems: 80,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    名称: str('', ['user', 'model', 'system'], 80),
                    等级: str('Lv.1 生涩', ['user', 'model', 'system'], 40),
                    关联: str('', ['user', 'model', 'system'], 80),
                    描述: str('', ['user', 'model'], 600),
                  },
                },
              },
              称号成就: {
                type: 'array',
                maxItems: 80,
                prefault: [],
                writers: ['user', 'model', 'system'],
                items: {
                  type: 'object',
                  properties: {
                    id: str('', ['user', 'model', 'system'], 80),
                    名称: str('', ['user', 'model', 'system'], 80),
                    品质: str('普通', ['user', 'model'], 30),
                    佩戴: boolField(false, ['user', 'system']),
                    来源: str('', ['user', 'model'], 200),
                    效果: str('', ['user', 'model', 'system'], 600),
                  },
                },
              },
            },
          },
        },
      },
      系统: {
        type: 'object',
        properties: {
          积分: numField(0, { writers: ['user', 'system'], integer: true, min: 0, max: 99999999 }),
          名称: str('沙盒终端', ['user', 'system'], 80),
          主推主题: str('', ['user', 'system'], 60),
          投影模式: { type: 'string', enum: ['纯终端', '后台语音', '具象投影', '可见', '半透明', '隐藏'], prefault: '纯终端', writers: ['user'] },
          投影自定义描述: str('', ['user'], 400),
          作弊模式: boolField(false, ['user']),
          开启骰子检定: boolField(true, ['user']),
          叙事设置: {
            type: 'object',
            properties: {
              人称: { type: 'string', enum: ['第三人称', '第二人称', '第一人称'], prefault: '第三人称', writers: ['user'] },
              篇幅预设: { type: 'string', enum: ['light', 'standard', 'flagship', 'complete'], prefault: 'standard', writers: ['user'] },
              启用四行动美化: boolField(true, ['user']),
            },
          },
          线索簿: {
            type: 'array',
            maxItems: 80,
            prefault: [],
            writers: ['user', 'model', 'system'],
            items: {
              type: 'object',
              properties: {
                id: str('', ['user', 'model', 'system'], 80),
                标题: str('', ['user', 'model', 'system'], 120),
                来源: str('', ['user', 'model', 'system'], 120),
                地点: str('', ['user', 'model', 'system'], 120),
                摘要: str('', ['user', 'model', 'system'], 600),
                相关主题: str('', ['user', 'model', 'system'], 120),
                状态: { type: 'string', enum: ['待探索', '已触发', '已忽略'], prefault: '待探索', writers: ['user', 'model', 'system'] },
                记录时间: str('', ['user', 'model', 'system'], 40),
              },
            },
          },
          过往任务: {
            type: 'array',
            maxItems: 80,
            prefault: [],
            writers: ['user', 'model', 'system'],
            items: {
              type: 'object',
              properties: {
                id: str('', ['user', 'model', 'system'], 80),
                编号: str('', ['user', 'model', 'system'], 40),
                标题: str('', ['user', 'model', 'system'], 160),
                类型: str('支线', ['user', 'model', 'system'], 30),
                结局: { type: 'string', enum: ['已完成', '部分完成', '失败', '放弃'], prefault: '已完成', writers: ['user', 'model', 'system'] },
                奖惩摘要: str('', ['user', 'model', 'system'], 300),
                归档时间: str('', ['user', 'model', 'system'], 40),
              },
            },
          },
          接口设置: {
            type: 'object',
            properties: {
              模式: { type: 'string', enum: ['follow_main', 'shared_custom', 'separate'], prefault: 'follow_main', writers: ['user'] },
              变量API: {
                type: 'object',
                properties: {
                  url: str('', ['user'], 300),
                  key: str('', ['user'], 200),
                  model: str('', ['user'], 120),
                  presetMode: { type: 'string', enum: ['follow_main', 'custom'], prefault: 'follow_main', writers: ['user'] },
                  presetName: str('', ['user'], 120),
                },
              },
              生成API: {
                type: 'object',
                properties: {
                  url: str('', ['user'], 300),
                  key: str('', ['user'], 200),
                  model: str('', ['user'], 120),
                  presetMode: { type: 'string', enum: ['follow_main', 'custom'], prefault: 'follow_main', writers: ['user'] },
                  presetName: str('', ['user'], 120),
                },
              },
            },
          },
        },
      },
      世界: {
        type: 'object',
        properties: {
          日期: str('第0天'),
          时间: str('凌晨2:40'),
          地点: str(''),
          环境: str(''),
          幻想模式: { type: 'string', enum: ['关闭', '里世界', '公开'], prefault: '关闭', writers: ['user', 'system'] },
          色情值: numField(15, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 100 }),
          色情值锁定: boolField(true, ['user']),
          在场人物: strArray(['user', 'model', 'system']),
          当前遭遇: {
            type: 'object',
            properties: {
              激活: boolField(false, ['user', 'model', 'system']),
              名称: str('', ['user', 'model', 'system'], 120),
              威胁等级: numField(1, { writers: ['user', 'model', 'system'], integer: true, min: 1, max: 3 }),
              敌方韧性: numField(100, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 100 }),
              脱困进度: numField(0, { writers: ['user', 'model', 'system'], integer: true, min: 0, max: 100 }),
              核心主题: strArray(['user', 'model', 'system'], 20),
              备注: str('', ['user', 'model', 'system'], 400),
            },
          },
          剧情引擎: {
            type: 'object',
            properties: {
              当前阶段: str('和平日常', ['user', 'model', 'system'], 60),
              锁死当前阶段: boolField(false, ['user']),
              下一阶段预设: str('自由无干预', ['user', 'system'], 60),
              节奏备注: str('', ['user', 'system'], 300),
            },
          },
        },
      },
    },
  },
});

return { MODULE_TABS, BODY_PART_SPECS, CLOTHES_SLOT_SPECS, FETISH_LEVEL_THRESHOLDS, BEHAVIOR_TO_FETISH_RULES, PRESET_FETISH_CATALOG, PARTNER_SPECIES_GROUPS, SEX_STAT_SPECS, SEX_HISTORY_SPECS, BEAST_WIFE_BRANCH_IDS, BLACK_QUEEN_P2 };
})();

// ---- lib/hq-compute.js ----
const { HQ_CUP_SIZES, HQ_FETISH_THRESHOLDS, hqShiftCup, computeBodyMetrics, computeFetishLevel, deriveFetishFromExperience, derivePerspectiveSnapshot, SPECIES_CATEGORY_ORDER, classifySpeciesGroup, deriveSpeciesPartners, deriveCumulativeCum, deriveBeastWifeStatus, buildSocialSceneDraft } = (() => {
// P2: Pure local computation helpers (body metrics, ERA-style fetish levels,
// PerspectiveSnapshot/1.0 derivation, and Social scene sync drafts).

const HQ_CUP_SIZES = Object.freeze(['AA', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']);
const HQ_FETISH_THRESHOLDS = Object.freeze([0, 20, 60, 140, 280, 500]);

const hqNum = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const hqObj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const hqArr = (value) => (Array.isArray(value) ? value : []);

function hqShiftCup(cup, delta) {
  const idx = HQ_CUP_SIZES.indexOf(String(cup || '').toUpperCase());
  if (idx < 0) return String(cup || '未记录');
  const target = Math.max(0, Math.min(HQ_CUP_SIZES.length - 1, idx + Math.round(hqNum(delta))));
  return HQ_CUP_SIZES[target];
}

function computeBodyMetrics(bodyData, uterus) {
  const d = hqObj(bodyData);
  const base = hqObj(d.基础);
  const mod = hqObj(d.修正);
  const u = hqObj(uterus);
  const hasBase = Object.keys(base).length > 0;
  const contentWeight = Object.prototype.hasOwnProperty.call(u, '内容物重量')
    ? hqNum(u.内容物重量)
    : hqNum(mod.内容物重量);
  const tempAbdomen = contentWeight > 0 ? hqNum(mod.内容物腹围) : 0;
  const weight = hasBase
    ? hqNum(base.体重) + hqNum(mod.体重) + contentWeight
    : hqNum(d.体重);
  return {
    hasBase,
    height: hasBase ? hqNum(base.身高) : hqNum(d.身高),
    weight,
    baseWeight: hqNum(base.体重),
    modWeight: hqNum(mod.体重),
    contentWeight,
    cup: hasBase ? hqShiftCup(base.罩杯, mod.罩杯) : (d.罩杯 || '未记录'),
    baseCup: base.罩杯,
    cupDelta: hqNum(mod.罩杯),
    bust: (hasBase ? hqNum(base.胸围) : hqNum(d.胸围)) + (hasBase ? hqNum(mod.胸围) : 0),
    baseBust: hqNum(base.胸围),
    waist: (hasBase ? hqNum(base.腰围) : hqNum(d.腰围)) + (hasBase ? hqNum(mod.腰围) : 0),
    baseWaist: hqNum(base.腰围),
    hip: (hasBase ? hqNum(base.臀围) : hqNum(d.臀围)) + (hasBase ? hqNum(mod.臀围) : 0),
    baseHip: hqNum(base.臀围),
    abdomen: (hasBase ? hqNum(base.腹围) : hqNum(d.腹围)) + (hasBase ? hqNum(mod.腹围) + tempAbdomen : 0),
    baseAbdomen: hqNum(base.腹围),
    tempAbdomen,
  };
}

function computeFetishLevel(exp, thresholds = HQ_FETISH_THRESHOLDS) {
  const safeExp = Math.max(0, Math.round(hqNum(exp, 0)));
  const steps = Array.isArray(thresholds) && thresholds.length >= 2 ? thresholds : HQ_FETISH_THRESHOLDS;
  const maxLv = steps.length - 1;
  let level = 0;
  for (let i = 1; i < steps.length; i += 1) {
    if (safeExp >= steps[i]) level = i;
    else break;
  }
  const floorExp = steps[level] ?? 0;
  const isMax = level >= maxLv;
  const nextLevelExp = isMax ? steps[maxLv] : steps[level + 1];
  const span = isMax ? 1 : Math.max(1, nextLevelExp - floorExp);
  const progressPct = isMax ? 100 : Math.max(0, Math.min(100, Math.round(((safeExp - floorExp) / span) * 100)));
  return {
    level,
    maxLevel: maxLv,
    currentExp: safeExp,
    floorExp,
    nextLevelExp,
    needExp: isMax ? 0 : Math.max(0, nextLevelExp - safeExp),
    progressPct,
    isMax,
  };
}

function deriveFetishFromExperience(fetishList, sexExp) {
  const list = hqArr(fetishList);
  const expObj = hqObj(sexExp);
  const behaviors = hqObj(expObj.行为);
  const bonusTable = {
    口交: hqNum(behaviors.口交?.次数) * 15,
    深喉: hqNum(behaviors.口交?.次数) * 12,
    小穴性交: hqNum(behaviors.小穴性交?.次数) * 15,
    肛交: hqNum(behaviors.肛交?.次数) * 20,
    乳交: hqNum(behaviors.乳交?.次数) * 15,
    中出次数: hqNum(expObj.中出次数) * 20,
    出轨性交次数: hqNum(expObj.出轨性交次数) * 16,
    虫姦次数: hqNum(expObj.虫姦次数) * 25,
    兽姦次数: hqNum(expObj.兽姦次数) * 25,
    出产性交次数: hqNum(expObj.出产性交次数) * 24,
    堕胎性交次数: hqNum(expObj.堕胎性交次数) * 26,
    公开场合: hqNum(expObj.出轨性交次数) * 12,
  };

  return list.map((item) => {
    const objItem = hqObj(item);
    const linked = hqArr(objItem.关联行为);
    const derivedBonus = linked.reduce((sum, key) => sum + hqNum(bonusTable[key], 0), 0);
    const storedExp = Math.max(0, Math.round(hqNum(objItem.经验, 0)));
    const effectiveExp = Math.max(storedExp, derivedBonus);
    const lvInfo = computeFetishLevel(effectiveExp);
    const finalLevel = Math.max(Math.min(5, Math.max(0, Math.round(hqNum(objItem.等级, 0)))), lvInfo.level);
    return {
      ...objItem,
      经验: effectiveExp,
      等级: finalLevel,
      _lvInfo: computeFetishLevel(Math.max(effectiveExp, HQ_FETISH_THRESHOLDS[finalLevel] ?? 0)),
      _derivedFromBehavior: derivedBonus,
    };
  });
}

function derivePerspectiveSnapshot(state, overridePose = null) {
  const host = hqObj(state?.宿主);
  const body = hqObj(host.身体);
  const uterus = hqObj(body.子宫);
  const preg = hqObj(uterus.怀孕);
  const cap = Math.max(5, hqNum(uterus.容量, 500));
  const cur = Math.max(0, hqNum(uterus.当前内容量, 0));
  const loadRatio = Math.max(0, Math.min(1, cur / cap));
  const pregWeeks = Math.max(0, hqNum(preg.孕周, 0));
  const pregRatio = preg.状态 && preg.状态 !== '未孕' ? Math.max(0.15, Math.min(1, pregWeeks / 40)) : 0;

  const autoT = Number(Math.max(loadRatio, pregRatio).toFixed(3));
  const explicitHyper = Number(uterus.超限比例 ?? uterus.hyper_ratio);
  const overflowRatio = cur > cap ? Math.max(0, Math.min(1, (cur - cap) / Math.max(1, cap))) : 0;
  const fetusCount = Math.max(1, Math.round(hqNum(preg.胎数, 1)));
  const multiHyper = (preg.状态 && preg.状态 !== '未孕' && pregWeeks >= 32 && fetusCount >= 2)
    ? Math.max(0.15, Math.min(1, (pregWeeks - 30) / 12))
    : 0;
  const autoHyperT = Number(Math.max(0, Math.min(1, Number.isFinite(explicitHyper) ? explicitHyper : Math.max(overflowRatio, multiHyper))).toFixed(3));

  const cervixText = String(uterus.子宫口?.开合 || uterus.宫口状态 || '');
  const autoGateOpen = /全开|撑开|大开|插入/.test(cervixText)
    ? 0.9
    : (/微开|频繁开合|软化/.test(cervixText) ? 0.45 : 0.1);

  const hasOverride = overridePose && typeof overridePose === 'object' &&
    (Number.isFinite(Number(overridePose.t)) || Number.isFinite(Number(overridePose.hyperT)) || Number.isFinite(Number(overridePose.gateOpen)));
  const t = hasOverride && Number.isFinite(Number(overridePose.t))
    ? Math.max(0, Math.min(1, Number(overridePose.t)))
    : autoT;
  const hyperT = hasOverride && Number.isFinite(Number(overridePose.hyperT))
    ? Math.max(0, Math.min(1, Number(overridePose.hyperT)))
    : autoHyperT;
  const gateOpen = hasOverride && Number.isFinite(Number(overridePose.gateOpen))
    ? Math.max(0, Math.min(1, Number(overridePose.gateOpen)))
    : autoGateOpen;

  let stage = 'rest';
  if (hyperT >= 0.2) stage = 'hyper';
  else if (t >= 0.78) stage = 'term';
  else if (t >= 0.45) stage = 'mid';
  else if (t >= 0.15) stage = 'early';

  const fillColor = /^#[0-9a-f]{3,8}$/i.test(String(uterus.图形?.液体色 || uterus.液体色 || ''))
    ? String(uterus.图形?.液体色 || uterus.液体色)
    : '#c97a95';

  const cornerTag = `${hyperT > 0 ? 'hyper' : (t >= 0.5 ? 'expanded' : 'rest')}${gateOpen >= 0.5 ? 'Open' : 'Closed'}`;

  return {
    format: 'perspective-snapshot/1.0',
    source: 'plugin_store',
    isOverride: Boolean(hasOverride),
    t,
    hyperT,
    gateOpen,
    autoT,
    autoHyperT,
    autoGateOpen,
    cornerTag,
    stage,
    loadPct: Math.round(loadRatio * 100),
    currentMl: cur,
    capacityMl: cap,
    development: Math.max(0, Math.min(100, hqNum(uterus.开发度, 0))),
    fillColor,
    layers: hqArr(uterus.图层),
    cervixSummary: [uterus.子宫口?.状态, uterus.子宫口?.开合].filter(Boolean).join(' · ') || '闭合',
    wallSummary: [uterus.内壁?.状态, uterus.内壁?.附着].filter(Boolean).join(' · ') || '平滑',
  };
}

function buildSocialSceneDraft(state, recentChangeNote = '') {
  const opts = recentChangeNote && typeof recentChangeNote === 'object'
    ? recentChangeNote
    : { note: recentChangeNote, selectedIds: [] };
  const note = String(opts.note || '').trim();
  const selectedSet = new Set(hqArr(opts.selectedIds).map(String));
  const list = hqArr(state?.宿主?.社交?.人物列表 || state?.宿主?.关系?.人物列表);
  const present = list.filter((p) => p && (p.在场 || (p.id && selectedSet.has(String(p.id)))));
  const absentImportant = list.filter((p) => p && !p.在场 && !selectedSet.has(String(p.id || '')) && p.重要度 === '核心');
  const world = hqObj(state?.世界);

  const formatDossierBrief = (p) => {
    const bits = [];
    if (p.种族 && p.种族 !== '人类') bits.push(`种族:${p.种族}`);
    if (p.里身份) bits.push(`里身份:${p.里身份}`);
    if (p.关系阶段) bits.push(`关系:${p.关系阶段}`);
    if (p.外貌) bits.push(`外貌:${p.外貌}`);
    if (p.性格口癖) bits.push(`口癖:${p.性格口癖}`);
    if (p.描述) bits.push(`设定:${p.描述}`);
    const events = hqArr(p.关键事件).slice(-2).map((e) => [e?.时间, e?.事件].filter(Boolean).join(' ')).filter(Boolean);
    if (events.length) bits.push(`近期事件:${events.join('；')}`);
    return bits.join('｜');
  };

  const lines = ['【本轮场景与出场人物设定】'];
  const envLine = [world.日期, world.时间, world.地点].filter(Boolean).join(' · ');
  if (envLine) lines.push(`场景锚点：${envLine}`);
  lines.push(
    present.length
      ? `当前在场重要人物：${present.map((p) => `${p.人物}（${p.身份 || '重要人物'}｜好感${p.好感 ?? 0}/支配${p.支配 ?? 0}/疑虑${p.疑虑 ?? 0}）`).join('、')}`
      : '当前在场重要人物：仅宿主独处（无其他重要人物在场）。',
  );
  if (present.length) {
    for (const person of present) {
      const brief = formatDossierBrief(person);
      if (brief) lines.push(`- ${person.人物}档案参考：${brief}`);
    }
  }
  if (absentImportant.length) {
    lines.push(`当前未到场的核心人物：${absentImportant.map((p) => p.人物).join('、')}（未出现前不要强行瞬移入场）。`);
  }
  if (note) lines.push(`补充指令：${note}`);
  lines.push('请严格按以上在场名单与关系设定推进本轮正文；单次无关路人无需写入重要人物档案。');
  return lines.join('\n');
}

const SPECIES_CATEGORY_ORDER = Object.freeze(['人形生物', '动物', '虫类', '触手', '魔物']);

function classifySpeciesGroup(rawSpecies) {
  const s = String(rawSpecies || '').trim();
  if (!s) return '人形生物';
  if (/触手/.test(s)) return '触手';
  if (/虫|蚁|蜂|蛾|蟑|蛭|幼虫|母虫/.test(s)) return '虫类';
  if (/犬|狗|狼|马|驹|豚|兽|猫|虎|狮|牛|羊|猪|鹿|狐/.test(s) && !/兽人/.test(s)) return '动物';
  if (/人|人类|白人|黑人|黄种|精灵|魅魔|兽人|哥布林|半兽|吸血鬼|天使|恶魔/.test(s)) return '人形生物';
  return '魔物';
}

function deriveSpeciesPartners(sexExp, legacyPartners) {
  const registered = hqArr(sexExp?.关系物种);
  if (registered.length) {
    const byCat = new Map(registered.map((r) => [r.类别, r]));
    return SPECIES_CATEGORY_ORDER.map((cat) => {
      const hit = byCat.get(cat);
      return {
        类别: cat,
        次数: Math.max(0, Math.round(hqNum(hit?.次数, 0))),
        物种描述: String(hit?.物种描述 || '').trim() || '暂无记录',
      };
    });
  }
  const agg = new Map(SPECIES_CATEGORY_ORDER.map((cat) => [cat, { 类别: cat, 次数: 0, species: new Set() }]));
  for (const p of hqArr(legacyPartners)) {
    const raw = String(p?.种族 || p?.物种 || '人类').trim();
    const cat = classifySpeciesGroup(raw);
    const slot = agg.get(cat);
    slot.次数 += Math.max(0, Math.round(hqNum(p?.次数, 0)));
    if (raw) slot.species.add(raw);
  }
  return SPECIES_CATEGORY_ORDER.map((cat) => {
    const slot = agg.get(cat);
    return {
      类别: cat,
      次数: slot.次数,
      物种描述: slot.species.size ? [...slot.species].join('、') : '暂无记录',
    };
  });
}

function deriveCumulativeCum(sexExp) {
  const explicit = hqArr(sexExp?.体内精液累计);
  if (explicit.length) {
    return explicit.map((row, idx) => ({
      id: row.id || `cum-${idx}`,
      部位: String(row.部位 || '未知部位'),
      总量ml: Math.max(0, hqNum(row.总量ml, 0)),
      物种来源: hqArr(row.物种来源).filter(Boolean),
    }));
  }
  const map = hqObj(sexExp?.体内精液);
  const sources = hqObj(sexExp?.精液来源);
  return Object.entries(map).map(([部位, vol], idx) => {
    const rawList = hqArr(sources[部位]).filter(Boolean);
    const speciesSet = new Set();
    for (const s of rawList) {
      const txt = String(s);
      if (/虫/.test(txt)) speciesSet.add('魔虫');
      else if (/马/.test(txt)) speciesSet.add('马类');
      else if (/犬|狗|狼/.test(txt)) speciesSet.add('犬/狼类');
      else if (/触手/.test(txt)) speciesSet.add('触手');
      else if (/人类|黑人|白人|男/.test(txt)) speciesSet.add('人类');
      else speciesSet.add('已知物种');
    }
    return {
      id: `cum-${idx}`,
      部位,
      总量ml: Math.max(0, hqNum(vol, 0)),
      物种来源: [...speciesSet],
    };
  });
}

function deriveBeastWifeStatus(state) {
  const sys = hqObj(state?.系统);
  const progress = hqObj(sys.主题进度);
  const lines = hqObj(sys.主题线);
  const baseDefs = [
    { id: 'dog_wife', 名称: '犬妻', 图标: 'dog' },
    { id: 'horse_wife', 名称: '马妻', 图标: 'horse' },
    { id: 'dragon_wife', 名称: '龙妻', 图标: 'dragon' },
    { id: 'pig_wife', 名称: '猪妻（观察槽）', 图标: 'pig' },
  ];
  const branchIds = new Set(['dog_wife', 'horse_wife']);
  for (const [id, meta] of Object.entries(lines)) {
    if (id === 'dragon_wife' || id === 'pig_wife' || meta?.分组 === '兽妻线') {
      branchIds.add(id);
    }
  }
  const branches = [...branchIds].map((id) => {
    const def = baseDefs.find((d) => d.id === id) || {};
    const meta = hqObj(lines[id]);
    const val = Math.max(0, Math.round(hqNum(progress[id]?.主进度 ?? meta.主进度, 0)));
    return {
      id,
      name: meta.名称 || def.名称 || id,
      icon: meta.图标 || def.图标 || 'dog',
      active: meta.状态 === '激活',
      val,
      meta,
    };
  });
  const dogVal = branches.find((b) => b.id === 'dog_wife')?.val ?? 0;
  const horseVal = branches.find((b) => b.id === 'horse_wife')?.val ?? 0;
  const sorted = [...branches].sort((a, b) => b.val - a.val);
  const dominant = sorted[0] || { id: 'dog_wife', icon: 'dog', name: '犬妻', val: dogVal };
  const secondary = sorted[1] || { id: 'horse_wife', icon: 'horse', name: '马妻', val: horseVal };
  const activeContractBranches = branches.filter((b) => b.val >= 60);
  const conflict = activeContractBranches.length >= 2;
  let badgeText = '并行驯化中（未定契）';
  let summaryText = '兽妻各分支均尚未达到专属成妻线（60），暂不构成跨种冲突。';
  if (conflict) {
    badgeText = '跨种背德 · 兽群共妻';
    summaryText = `${activeContractBranches.map((b) => b.name).join('与')}等多脉皆已深入成妻阈值（≥60）；独占欲与跨种印记同时存在，每次交互触发出轨/背德张力。`;
  } else if (activeContractBranches.length === 1) {
    const solo = activeContractBranches[0];
    badgeText = `${solo.name}专宠期`;
    summaryText = `已优先缔结${solo.name}从属契约；其余兽类互动记入异种/兽姦经验，若另一分支同时推进至 ≥60 将触发跨种共妻冲突。`;
  }
  return {
    dogVal,
    horseVal,
    branches,
    dominantId: dominant.id,
    secondaryId: secondary.id,
    dominantIcon: dominant.icon,
    secondaryIcon: secondary.icon,
    conflict,
    badgeText,
    summaryText,
  };
}


return { HQ_CUP_SIZES, HQ_FETISH_THRESHOLDS, hqShiftCup, computeBodyMetrics, computeFetishLevel, deriveFetishFromExperience, derivePerspectiveSnapshot, SPECIES_CATEGORY_ORDER, classifySpeciesGroup, deriveSpeciesPartners, deriveCumulativeCum, deriveBeastWifeStatus, buildSocialSceneDraft };
})();

// ---- lib/hq-sandbox-engine.js ----
const { COMBAT_POSTURES, HYPNOSIS_TIERS, ANCHOR_STATES, STORY_STAGES, FANTASY_MODES, WORLD_EROTIC_TIERS, TERMINAL_MODES, DLC_THEME_CATALOG, NARRATIVE_PERSONS, NARRATIVE_LENGTH_PRESETS, ECONOMY_ANCHORS, WIZARD_PRESETS, normalizeFantasyMode, normalizeTerminalMode, describeWorldEroticLevel, rollD20, rollCombatClash, rollEscapeCheck, rollDailySelfControl, buildNarrativeDirective, buildStoryEngineDirective, buildWorldParamsDirective, buildFetishSliceDirective, buildActionChoiceRegexPreset, composeWizardProfileText, buildClueTriggerText, buildShopQueryCommand } = (() => {
// Sandbox Worldbook Refactor Engine (Chapter 5, Sections 8-14)
// Pure deterministic-capable helpers for:
//   - Section 8: Combat HUD & local 1d20 checker (combat, escape, daily self-control C10)
//   - Section 9: 3-tier hypnosis & C13 metadata constants
//   - Section 10: Modular Opening Profile Wizard presets (2 modern + 3 fantasy)
//   - Section 11: Clues Book trigger & new 5-tier shop economy anchors
//   - Section 12: Narrative person / length presets & ST 4-action regex preset JSON
//   - Section 14: Story Drive Engine stages & Stage Lock directives

const COMBAT_POSTURES = Object.freeze(['非战斗', '交锋中', '劣势', '力尽受制']);

const HYPNOSIS_TIERS = Object.freeze(['低阶', '中阶', '高阶']);

const ANCHOR_STATES = Object.freeze(['日常', '执勤', '变身']);

const FANTASY_MODES = Object.freeze([
  Object.freeze({ id: '关闭', label: '关闭（纯现代）', desc: '仅限现代都市规则，无魔法/异界渗透' }),
  Object.freeze({ id: '里世界', label: '里世界（暗面幻想）', desc: '表世界正常，暗面存在裂缝/异种/魔法少女' }),
  Object.freeze({ id: '公开', label: '公开（全幻想融合）', desc: '魔法、公会、传送门哨站与异族公开共存' }),
]);

const WORLD_EROTIC_TIERS = Object.freeze([
  Object.freeze({ min: 0, max: 19, label: '正常清朗', desc: '现实秩序占主导，旁人默认按常规道德审视异常' }),
  Object.freeze({ min: 20, max: 39, label: '暗流涌动', desc: '表面保守体面，私密圈子与暗面传闻开始滋生' }),
  Object.freeze({ min: 40, max: 59, label: '暧昧开放', desc: '大尺度着装、暧昧试探与擦边行为更容易被默许' }),
  Object.freeze({ min: 60, max: 79, label: '情欲弥漫', desc: '社会风气显著色气化，公众场合的越界阻尼大幅降低' }),
  Object.freeze({ min: 80, max: 100, label: '纵欲日常', desc: '高淫乱基准线，暴露、服从与特殊关系易被当成常态' }),
]);

const TERMINAL_MODES = Object.freeze([
  Object.freeze({ id: '纯终端', label: '纯终端（默认）', legacy: '隐藏', desc: '仅宿主可见的极简电子终端界面，零实景投影' }),
  Object.freeze({ id: '后台语音', label: '后台语音', legacy: '半透明', desc: '无实体光影，仅通过颅内/耳畔低语提示与下发指令' }),
  Object.freeze({ id: '具象投影', label: '具象投影', legacy: '可见', desc: '可在视野中投射半实体面板或自定义形象（可填自定义描述）' }),
]);

const DLC_THEME_CATALOG = Object.freeze({
  magical_girl: Object.freeze({
    id: 'magical_girl',
    名称: '魔法少女线',
    图标: 'magic',
    分组: 'DLC 主题',
    主进度标签: '魔装同步度',
    stage: 'M0 未变身',
    简介: '变身魔装、三阶潜伏、双极必杀与战败分流。',
  }),
  dragon_wife: Object.freeze({
    id: 'dragon_wife',
    名称: '龙妻',
    图标: 'dragon',
    分组: '兽妻线',
    主进度标签: '龙妻臣服度',
    stage: 'DR0 初遇',
    简介: '幻想兽妻分支：四足带翼真龙坐骑、巨根崇拜与云端宝床独占。',
  }),
  pig_wife: Object.freeze({
    id: 'pig_wife',
    名称: '猪妻（观察槽）',
    图标: 'pig',
    分组: '兽妻线',
    主进度标签: '观察倾向度',
    stage: 'P0 预留',
    简介: '兽妻线预留观察分支，默认暂停按需触发。',
  }),
  dark_curse: Object.freeze({
    id: 'dark_curse',
    名称: '暗黑诅咒线',
    图标: 'curse',
    分组: 'DLC 主题',
    主进度标签: '诅咒侵蚀度',
    stage: 'D0 潜伏',
    简介: '可选暗黑道具化与诅咒魔物扩展分包。',
  }),
});

function normalizeFantasyMode(val) {
  if (val === true) return '里世界';
  if (val === '里世界' || val === '公开' || val === '关闭') return val;
  return '关闭';
}

function normalizeTerminalMode(val) {
  const s = String(val || '').trim();
  if (s === '隐藏' || s === '纯终端' || !s) return '纯终端';
  if (s === '半透明' || s === '后台语音') return '后台语音';
  if (s === '可见' || s === '具象投影') return '具象投影';
  return '纯终端';
}

function describeWorldEroticLevel(val = 15) {
  const n = clampInt(val, 0, 100, 15);
  const tier = WORLD_EROTIC_TIERS.find((t) => n >= t.min && n <= t.max) || WORLD_EROTIC_TIERS[0];
  return { value: n, ...tier };
}

const STORY_STAGES = Object.freeze([
  Object.freeze({ id: '和平日常', label: '和平日常', desc: '普通生活、社交铺垫与无高压日常互动' }),
  Object.freeze({ id: '都市探索与传闻', label: '都市探索与传闻', desc: '踩点调查、触发线索簿与潜伏异闻' }),
  Object.freeze({ id: '日常色气困境', label: '日常色气困境', desc: 'C10 自控检定、衣饰破绽与掉马边缘拉扯' }),
  Object.freeze({ id: '潜伏与异变渗透', label: '潜伏与异变渗透', desc: '异种残留、催眠暗示加深或暗面侵蚀' }),
  Object.freeze({ id: '正面战斗与对抗', label: '正面战斗与对抗', desc: '魔法少女 / 冒险者 / 异变体正面交锋检定' }),
  Object.freeze({ id: '战败受制与调教', label: '战败受制与调教', desc: '俘获束缚、战败调教与脱困拔河推进' }),
  Object.freeze({ id: '亲密共居与仪式', label: '亲密共居与仪式', desc: '长期同居、契约加深或专属仪式展开' }),
  Object.freeze({ id: '自由无干预', label: '自由无干预', desc: '完全交由 AI 按当前聊天自然推演节奏' }),
]);

const NARRATIVE_PERSONS = Object.freeze([
  Object.freeze({
    id: '第三人称',
    label: '第三人称（默认 · 她/姓名）',
    directive: '严格使用第三人称限知视角（使用宿主姓名或“她”）进行沉浸式叙述，禁止切换到“你/我”第二或第一人称旁白。',
  }),
  Object.freeze({
    id: '第二人称',
    label: '第二人称（你）',
    directive: '严格使用第二人称（“你”）代入宿主视角进行沉浸式叙述，动作、感官与心理活动均以“你”为主语。',
  }),
  Object.freeze({
    id: '第一人称',
    label: '第一人称（我）',
    directive: '严格使用第一人称内心独白视角（“我”）进行沉浸式叙述，细腻呈现宿主当下的感知与情绪波动。',
  }),
]);

const NARRATIVE_LENGTH_PRESETS = Object.freeze([
  Object.freeze({
    id: 'light',
    label: '轻量（省流）',
    shortRange: '500–900 字',
    keyRange: '900–1,500 字',
    desc: '快节奏对话与日常过渡，省 Token / 计费友好。',
  }),
  Object.freeze({
    id: 'standard',
    label: '标准（默认）',
    shortRange: '800–2,200 字',
    keyRange: '2,200–3,000 字',
    desc: '兼顾场景描写、心理刻画与节奏张力。',
  }),
  Object.freeze({
    id: 'flagship',
    label: '旗舰（长文）',
    shortRange: '2,200–4,500 字',
    keyRange: '2,200–4,500 字',
    desc: '高频细节、感官铺陈与多人心理博弈长段渲染。',
  }),
  Object.freeze({
    id: 'complete',
    label: '完整（全展开）',
    shortRange: '4,000–6,000 字',
    keyRange: '4,000–6,000 字',
    desc: '重要转折、战斗攻防与完整事件全段落深描。',
  }),
]);

const ECONOMY_ANCHORS = Object.freeze({
  sideTask: '100–300',
  mainTask: '400–1,000',
  failPenalty: '50–100',
  shopTiers: Object.freeze([
    Object.freeze({ tier: 'Lv.1', range: '100–300', desc: '消耗品 / 一次性情趣小道具' }),
    Object.freeze({ tier: 'Lv.2', range: '300–800', desc: '常规情趣服饰 / 基础功能件' }),
    Object.freeze({ tier: 'Lv.3', range: '800–1,800', desc: '长效改造药剂 / 进阶装备 / 战术防具' }),
    Object.freeze({ tier: 'Lv.4', range: '2,000–4,500', desc: '深度体制改造 / 专属契约 / 强力奇物' }),
    Object.freeze({ tier: 'Lv.5', range: '5,000–10,000', desc: '传说级 / 终局专属规则改写器物' }),
  ]),
});

const WIZARD_PRESETS = Object.freeze([
  Object.freeze({
    id: 'modern_office',
    label: '都市白领',
    group: '现代开局',
    name: '林晚',
    sex: '女',
    age: 26,
    race: '人类',
    bodyDetail: '女性（易敏感体质，易被衣料和视线刺激）',
    surfaceJob: '广告公司资深文案',
    hiddenJob: '尚无里身份',
    height: 168,
    weight: 51,
    cup: 'D',
    measurements: '86 / 61 / 89',
    appearance: '黑色长发低马尾，眼下有一颗小痣；平时穿剪裁合身的白衬衫与及膝包臀裙。',
    outfit: '白色修身衬衫、黑色及膝包臀裙、薄透黑丝、7cm 低跟通勤鞋',
    personality: '表面克制礼貌、习惯照章办事，但内心在高压与注视下容易动摇。',
    fantasyMode: '关闭',
    eroticLevel: 15,
    terminalMode: '纯终端',
    person: '第三人称',
    lengthPreset: 'standard',
    diceEnabled: true,
    theme: '',
    worldPlace: '临湾 CBD · 写字楼 17 层',
    worldEnv: '夜雨刚停，加班后的写字楼走廊冷清安静',
  }),
  Object.freeze({
    id: 'modern_student',
    label: '清纯女大学生',
    group: '现代开局',
    name: '沈清禾',
    sex: '女',
    age: 20,
    race: '人类',
    bodyDetail: '女性（皮肤白皙易留红痕，对体温与耳语敏感）',
    surfaceJob: '临湾大学文学院二年级学生',
    hiddenJob: '兼职咖啡馆侍应 / 尚无暗面名号',
    height: 163,
    weight: 47,
    cup: 'C',
    measurements: '82 / 58 / 85',
    appearance: '齐肩深棕柔顺长发，鹿眼微圆，平时爱戴细框眼镜，声音轻软。',
    outfit: '米白色针织开衫、学院格纹百褶短裙、白棉中筒袜、小皮鞋',
    personality: '温顺害羞、怕给别人添麻烦，遇到权威或暧昧试探时往往不知该如何拒绝。',
    fantasyMode: '关闭',
    eroticLevel: 15,
    terminalMode: '纯终端',
    person: '第三人称',
    lengthPreset: 'standard',
    diceEnabled: true,
    theme: '',
    worldPlace: '临湾大学 · 晚自习教学楼与校门林荫道',
    worldEnv: '九点半下课铃响后，路灯在湿润路面上泛起暖黄光晕',
  }),
  Object.freeze({
    id: 'fantasy_adventurer',
    label: '见习冒险者',
    group: '幻想/西幻开局',
    name: '艾琳',
    sex: '女',
    age: 20,
    race: '人类',
    bodyDetail: '女性（魔力亲和度高，魔力枯竭后身体极易软化受制）',
    surfaceJob: '青铜级公会见习斥候',
    hiddenJob: '临湾异界裂缝巡查外勤',
    height: 166,
    weight: 50,
    cup: 'C',
    measurements: '84 / 59 / 88',
    appearance: '栗色高马尾，绿瞳清亮，腰间悬着短匕首与公会铜牌，大腿系着皮质绑带。',
    outfit: '轻革胸甲、束腰亚麻短 tunic、露肩斗篷、紧身皮短裤与过膝长筒皮靴',
    personality: '好胜不服输、自尊心强，嘴硬不肯求饶，却害怕连累同伴而独自硬扛。',
    fantasyMode: '里世界',
    eroticLevel: 30,
    terminalMode: '纯终端',
    person: '第三人称',
    lengthPreset: 'standard',
    diceEnabled: true,
    theme: '',
    worldPlace: '公会委托大厅与边缘迷雾森林入口',
    worldEnv: '暮色压低树冠，潮湿苔藓间飘浮着淡淡孢子味',
  }),
  Object.freeze({
    id: 'fantasy_knight',
    label: '见习女骑士',
    group: '幻想/西幻开局',
    name: '芙蕾雅',
    sex: '女',
    age: 22,
    race: '人类',
    bodyDetail: '女性（长期受高强度体能训练，腰腹紧致，受破甲或拘束时反差极大）',
    surfaceJob: '白银圣堂见习女骑士',
    hiddenJob: '异端与地下魔物清剿候补',
    height: 171,
    weight: 54,
    cup: 'D',
    measurements: '88 / 60 / 90',
    appearance: '银金色长编发束于肩侧，琥珀眼瞳坚毅，锁骨处常被重甲磨出浅红印。',
    outfit: '银白半身轻铠、高领弹性内衬战衣、深蓝骑士披风与金属护腿',
    personality: '恪守骑士荣誉与矜持，越是在战败或羞耻境遇里越强撑体面。',
    fantasyMode: '公开',
    eroticLevel: 30,
    terminalMode: '纯终端',
    person: '第三人称',
    lengthPreset: 'standard',
    diceEnabled: true,
    theme: '',
    worldPlace: '圣堂外城校场 / 废弃地下遗迹',
    worldEnv: '火把在湿冷石壁上摇曳，盔甲与锁链发出清脆碰撞声',
  }),
  Object.freeze({
    id: 'fantasy_nun',
    label: '见习修女',
    group: '幻想/西幻开局',
    name: '塞西莉亚',
    sex: '女',
    age: 21,
    race: '人类（带微弱圣光灵质）',
    bodyDetail: '女性（受神圣戒律压抑情欲，一旦破戒或被寄生催眠便反噬剧烈）',
    surfaceJob: '教会疗养院见习祈祷修女',
    hiddenJob: '地下忏悔室与异常患者看护者',
    height: 164,
    weight: 48,
    cup: 'D',
    measurements: '87 / 57 / 86',
    appearance: '柔顺白金直发收在黑色修女头巾内，苍蓝眼眸温顺垂落，颈戴银质十字架。',
    outfit: '黑白双层长摆修女服、高叉弹性内衬、白色丝袜与细带漆皮鞋',
    personality: '虔诚柔和、习惯替他人祈祷与承担罪责，对亵渎与越界暗示有着危险的顺从倾向。',
    fantasyMode: '里世界',
    eroticLevel: 35,
    terminalMode: '纯终端',
    person: '第三人称',
    lengthPreset: 'standard',
    diceEnabled: true,
    theme: '',
    worldPlace: '圣灰修道院侧廊与夜间祈祷堂',
    worldEnv: '蜡烛微火在彩绘玻璃下跳动，空气中混着没药香烟与雨气',
  }),
]);

function clampInt(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function rollD20(rng = null) {
  if (typeof rng === 'function') {
    const v = Number(rng());
    if (Number.isFinite(v)) {
      if (v >= 1 && v <= 20 && Number.isInteger(v)) return v;
      return clampInt(Math.floor(Math.max(0, Math.min(0.999999, v)) * 20) + 1, 1, 20, 10);
    }
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return (arr[0] % 20) + 1;
  }
  return Math.floor(Math.random() * 20) + 1;
}

function rollCombatClash({
  basePower = 60,
  stamina = 60,
  posture = '交锋中',
  threatLevel = 1,
  chargeBonus = 0,
  targetName = '敌方目标',
  contextNote = '',
  rng = null,
} = {}) {
  const d20 = rollD20(rng);
  const powerBonus = Math.floor(clampInt(basePower, 0, 300, 60) / 5);
  const chargeAdd = Math.floor(clampInt(chargeBonus, 0, 100, 0) / 25);
  let statusMod = 0;
  const reasons = [];
  if (Number(stamina) < 30) {
    statusMod -= 4;
    reasons.push('体力<30力竭破绽(-4)');
  }
  if (posture === '劣势') {
    statusMod -= 2;
    reasons.push('劣势姿态(-2)');
  } else if (posture === '力尽受制') {
    statusMod -= 5;
    reasons.push('力尽受制(-5)');
  }
  if (chargeAdd > 0) reasons.push(`爆发充能(+${chargeAdd})`);

  const dc = 12 + (clampInt(threatLevel, 1, 3, 1) - 1) * 4;
  const total = d20 + powerBonus + chargeAdd + statusMod;
  const diff = total - dc;

  let tier = '僵持擦边';
  let enemyToughnessDelta = -12;
  let staminaDelta = -8;
  if (d20 === 20 || diff >= 5) {
    tier = '大成功（压制破防）';
    enemyToughnessDelta = -32;
    staminaDelta = -5;
  } else if (diff >= 0) {
    tier = '交锋占优';
    enemyToughnessDelta = -18;
    staminaDelta = -7;
  } else if (d20 === 1 || diff <= -5) {
    tier = '彻底失守（破甲/受制风险）';
    enemyToughnessDelta = 0;
    staminaDelta = -16;
  } else {
    tier = '劣势受挫';
    enemyToughnessDelta = -6;
    staminaDelta = -12;
  }

  const modDetail = reasons.length ? ` [${reasons.join('，')}]` : '';
  const noteSuffix = contextNote ? `｜行动：${contextNote}` : '';
  const summary = `【战斗交锋检定】对 ${targetName}（威胁 Lv.${threatLevel}）｜1d20(${d20}) + 战力(${powerBonus})${chargeAdd ? ` + 充能(${chargeAdd})` : ''}${statusMod ? ` ${statusMod}` : ''} = ${total} vs DC ${dc} → 【${tier}】${modDetail}`;
  const factLine = `[必要事实] 本轮战斗交锋检定结果：${summary}${noteSuffix}。请严格依据「${tier}」描写攻防后果与招式破绽，不要擅自改写骰点结果。`;

  return {
    mode: 'combat',
    d20,
    powerBonus,
    chargeAdd,
    statusMod,
    total,
    dc,
    tier,
    enemyToughnessDelta,
    staminaDelta,
    summary,
    factLine,
  };
}

function rollEscapeCheck({
  basePower = 60,
  stamina = 60,
  currentProgress = 0,
  threatLevel = 1,
  contextNote = '',
  rng = null,
} = {}) {
  const d20 = rollD20(rng);
  const powerBonus = Math.floor(clampInt(basePower, 0, 300, 60) / 10);
  const statusMod = Number(stamina) < 30 ? -3 : 0;
  const dc = 11 + clampInt(threatLevel, 1, 3, 1) * 2;
  const total = d20 + powerBonus + statusMod;
  const diff = total - dc;

  let tier = '挣扎受阻';
  let progressDelta = 10;
  if (d20 === 20 || diff >= 5) {
    tier = '关键突破';
    progressDelta = 45;
  } else if (diff >= 0) {
    tier = '拉开间隙';
    progressDelta = 28;
  } else if (d20 === 1 || diff <= -5) {
    tier = '彻底压回（锁死加深）';
    progressDelta = -20;
  } else {
    tier = '险些挣脱却被拉回';
    progressDelta = 8;
  }

  const nextProgress = clampInt(Number(currentProgress || 0) + progressDelta, 0, 100, 0);
  const escaped = nextProgress >= 100;
  const noteSuffix = contextNote ? `｜动作：${contextNote}` : '';
  const summary = `【战败脱困检定】1d20(${d20}) + 体能(${powerBonus})${statusMod ? ` ${statusMod}` : ''} = ${total} vs DC ${dc} → 【${tier}】（脱困进度 ${currentProgress}% → ${nextProgress}%${escaped ? ' · 达成脱困' : ''}）`;
  const factLine = `[必要事实] 本轮脱困拔河检定结果：${summary}${noteSuffix}。请严格按当前脱困进度描写束缚变化与挣脱余地。`;

  return {
    mode: 'escape',
    d20,
    powerBonus,
    statusMod,
    total,
    dc,
    tier,
    progressDelta,
    nextProgress,
    escaped,
    summary,
    factLine,
  };
}

function rollDailySelfControl({
  spirit = 45,
  pressureLoad = 2,
  fetishLevel = 1,
  dc = 13,
  contextNote = '',
  rng = null,
} = {}) {
  const d20 = rollD20(rng);
  const safeSpirit = clampInt(spirit, 0, 200, 45);
  const spiritBonus = Math.floor(safeSpirit / 10);
  const pressure = clampInt(pressureLoad, 1, 5, 2);
  const fetishLv = clampInt(fetishLevel, 0, 5, 1);
  const targetDc = clampInt(dc, 8, 25, 13);
  const total = d20 + spiritBonus - pressure - fetishLv;
  const diff = total - targetDc;

  let tier = '惊险擦边';
  let tierHint = '勉强守住表情与动作，但指尖发抖、耳根潮红，在对方眼中留下一闪而逝的可疑破绽。';
  if (d20 === 20 || diff >= 5) {
    tier = '大成功';
    tierHint = '完美压下快感与呼吸异常，冷静掩饰住所有衣饰与生理异常，甚至反将一军化解试探。';
  } else if (diff >= 0) {
    tier = '惊险擦边';
  } else if (d20 === 1 || diff <= -5) {
    tier = '彻底失守';
    tierHint = '感官彻底盖过理性：声音破碎漏喘、腿软扶不住或当场暴露身体异常与服从反射。';
  } else {
    tier = '微幅失守';
    tierHint = '声音忽地漏出一丝细颤、答话走神或步态微乱，未能彻底遮住异常，留给旁人进一步追问的把柄。';
  }

  const noteSuffix = contextNote ? `｜场景：${contextNote}` : '';
  const summary = `【日常自控检定 C10】1d20(${d20}) + 精神(${spiritBonus}) - 内压(${pressure}) - 性癖(${fetishLv}) = ${total} vs DC ${targetDc} → 【${tier}】`;
  const factLine = `[必要事实] 日常自控检定结果：${summary}${noteSuffix}。判定表现要求：${tierHint}`;

  return {
    mode: 'self_control',
    d20,
    spiritBonus,
    pressureLoad: pressure,
    fetishLevel: fetishLv,
    total,
    dc: targetDc,
    tier,
    tierHint,
    summary,
    factLine,
  };
}

function buildNarrativeDirective(settings) {
  const cfg = settings && typeof settings === 'object' ? settings : {};
  const personId = cfg.人称 || '第三人称';
  const person = NARRATIVE_PERSONS.find((p) => p.id === personId) || NARRATIVE_PERSONS[0];
  const lengthId = cfg.篇幅预设 || 'standard';
  const lengthPreset = NARRATIVE_LENGTH_PRESETS.find((l) => l.id === lengthId) || NARRATIVE_LENGTH_PRESETS[1];
  const fourChoices = cfg.启用四行动美化 !== false;
  const parts = [
    `[必要事实] 叙事视角要求：${person.directive}`,
    `本轮篇幅参考：【${lengthPreset.label}】常规互动约 ${lengthPreset.shortRange}，核心剧情/高潮场景约 ${lengthPreset.keyRange}，避免水字数或草率断尾。`,
  ];
  if (fourChoices) {
    parts.push('正文末尾必须附带规范格式：\n【行动抉择】\n[选项1] ...\n[选项2] ...\n[选项3] ...\n[选项4] ...');
  }
  return parts.join('\n');
}

function buildStoryEngineDirective(storyEngine) {
  const se = storyEngine && typeof storyEngine === 'object' ? storyEngine : {};
  const stage = String(se.当前阶段 || '和平日常');
  const locked = Boolean(se.锁死当前阶段);
  const nextPreset = String(se.下一阶段预设 || '自由无干预');
  const note = String(se.节奏备注 || '').trim();

  if (locked) {
    return `[必要事实] 【剧情阶段锁已启用】当前剧情阶段已锁定为【${stage}】，严禁擅自推进至下一大阶段、强行转场脱离当前事件，或仓促收尾完结；本轮请专注于【${stage}】阶段内的细腻互动与细节推演。${note ? `导演备注：${note}` : ''}`;
  }
  if (stage === '自由无干预' && (!nextPreset || nextPreset === '自由无干预')) {
    return note ? `[必要事实] 剧情节奏参考（自由无干预）：${note}` : '';
  }
  const nextHint = nextPreset && nextPreset !== '自由无干预' && nextPreset !== stage
    ? `；在条件自然成熟时，可将剧情重心平稳过渡向【${nextPreset}】`
    : '';
  return `[必要事实] 当前剧情阶段参考：【${stage}】${nextHint}。${note ? `导演备注：${note}` : ''}`;
}

function buildActionChoiceRegexPreset() {
  return {
    id: 'hq-sandbox-4action-choices-v1',
    scriptName: '宿主调教系统 · 4 行动抉择交互框',
    findRegex: '/【行动抉择】\\s*(?:\\n|\\r\\n)+\\[选项1\\]([^\\n]+)\\s*(?:\\n|\\r\\n)+\\[选项2\\]([^\\n]+)\\s*(?:\\n|\\r\\n)+\\[选项3\\]([^\\n]+)\\s*(?:\\n|\\r\\n)+\\[选项4\\]([^\\n]+)/g',
    replaceString: '<div class="hq-st-choices"><div class="hq-st-choices-head">行动抉择</div><div class="hq-st-choices-grid"><button type="button" class="hq-st-choice" onclick="(function(b){var t=document.querySelector(\'#send_textarea\');if(t){t.value=b.dataset.choice;t.dispatchEvent(new Event(\'input\',{bubbles:true}));t.focus();}})(this)" data-choice="$1"><span>选项 1</span><b>$1</b></button><button type="button" class="hq-st-choice" onclick="(function(b){var t=document.querySelector(\'#send_textarea\');if(t){t.value=b.dataset.choice;t.dispatchEvent(new Event(\'input\',{bubbles:true}));t.focus();}})(this)" data-choice="$2"><span>选项 2</span><b>$2</b></button><button type="button" class="hq-st-choice" onclick="(function(b){var t=document.querySelector(\'#send_textarea\');if(t){t.value=b.dataset.choice;t.dispatchEvent(new Event(\'input\',{bubbles:true}));t.focus();}})(this)" data-choice="$3"><span>选项 3</span><b>$3</b></button><button type="button" class="hq-st-choice" onclick="(function(b){var t=document.querySelector(\'#send_textarea\');if(t){t.value=b.dataset.choice;t.dispatchEvent(new Event(\'input\',{bubbles:true}));t.focus();}})(this)" data-choice="$4"><span>选项 4</span><b>$4</b></button></div></div>',
    trimStrings: [],
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    runOnEdit: true,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
  };
}

function buildWorldParamsDirective(world = {}, system = {}) {
  const fMode = normalizeFantasyMode(world?.幻想模式);
  const erotic = describeWorldEroticLevel(world?.色情值 ?? 15);
  const locked = world?.色情值锁定 !== false;
  const termMode = normalizeTerminalMode(system?.投影模式);
  const termDesc = String(system?.投影自定义描述 || '').trim();
  const modeMeta = FANTASY_MODES.find((m) => m.id === fMode) || FANTASY_MODES[0];
  return [
    `[必要事实] 世界观参数：幻想模式【${fMode}】（${modeMeta.desc}）；世界色情值 ${erotic.value}/100（档位：${erotic.label}，${erotic.desc}；${locked ? '已锁定，不得私自上调风气基线' : '允许随大范围事件渐进演化'}）。`,
    `沙盒终端存在形态：【${termMode}】${termMode === '具象投影' && termDesc ? `（自定义外观：${termDesc}）` : ''}。`,
  ].join('\n');
}

function buildFetishSliceDirective(fetishList = [], anchorState = '日常') {
  const list = Array.isArray(fetishList) ? fetishList : [];
  const sliceKey = anchorState === '亲密态'
    ? '亲密态'
    : ((anchorState === '执勤' || anchorState === '变身' || anchorState === '执勤战斗态') ? '执勤战斗态' : '日常态');
  const active = list.filter((f) => f && ((Number(f.等级) || 0) >= 3 || f.觉醒癖好 || f.三态切片?.[sliceKey]));
  if (!active.length) return '';
  const lines = active.slice(0, 6).map((f) => {
    const sliceText = f.三态切片?.[sliceKey] || f.觉醒癖好 || f.描述 || '';
    return `- ${f.名称}(Lv.${f.等级 ?? 0})｜${sliceKey}表现：${sliceText}`;
  });
  return `[必要事实] 宿主已觉醒性癖条件反射（${sliceKey}切片，按当前状态触发）：\n${lines.join('\n')}`;
}

function composeWizardProfileText(fields = {}) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const person = NARRATIVE_PERSONS.find((p) => p.id === (f.person || '第三人称')) || NARRATIVE_PERSONS[0];
  const lengthPreset = NARRATIVE_LENGTH_PRESETS.find((l) => l.id === (f.lengthPreset || 'standard')) || NARRATIVE_LENGTH_PRESETS[1];
  const jobLine = [f.surfaceJob, f.hiddenJob && f.hiddenJob !== '尚无里身份' ? `里身份：${f.hiddenJob}` : '']
    .filter(Boolean)
    .join(' / ');
  const fMode = normalizeFantasyMode(f.fantasyMode);
  const worldModeLabel = fMode === '关闭'
    ? '幻想模式：关闭（纯现代都市基调）'
    : `幻想模式：${fMode}（已开启幻想世界观适配）`;
  const termMode = normalizeTerminalMode(f.terminalMode || f.projectionMode);
  const erotic = describeWorldEroticLevel(f.eroticLevel ?? 15);
  const lines = [
    '【开局档案设定】',
    `姓名：${f.name || '林晚'}`,
    `性别 / 年龄 / 种族：${f.sex || '女'} · ${f.age || 20} 岁 · ${f.race || '人类'}`,
    f.bodyDetail ? `女性体质细节：${f.bodyDetail}` : '',
    `表/里职业：${jobLine || '未定'}`,
    `体格三围：身高 ${f.height || 165}cm · 体重 ${f.weight || 50}kg · ${f.cup || 'C'} 罩杯 · 三围 ${f.measurements || '85 / 59 / 88'}`,
    `外貌特征：${f.appearance || '未记录'}`,
    `初始穿搭：${f.outfit || '未记录'}`,
    `性格基调：${f.personality || '待展开'}`,
    `初始地点与环境：${[f.worldPlace, f.worldEnv].filter(Boolean).join('｜') || '临湾普通日常场景'}`,
    `初始世界与终端参数：${worldModeLabel}｜世界色情值 ${erotic.value}/100（${erotic.label}）｜沙盒终端形态：${termMode}｜检定开关 ${f.diceEnabled !== false ? '开启(1d20)' : '纯叙事'}`,
    f.theme ? `初始关注路线：${f.theme}` : '',
    `叙事要求：${person.id}｜篇幅【${lengthPreset.label}（${lengthPreset.shortRange}）】`,
    '',
    '请从上述初始地点与生活日常自然开场；不要默认强制绑定任何路线主题，开篇只需轻微埋入一点异常或契机，并在结尾附带【行动抉择】4 个选项。',
  ];
  return lines.filter((line) => line !== '').join('\n');
}

function buildClueTriggerText(clue = {}) {
  const c = clue && typeof clue === 'object' ? clue : {};
  const parts = [`我决定顺着线索【${c.标题 || '未知线索'}】去调查看看`];
  if (c.地点) parts.push(`前往地点：${c.地点}`);
  if (c.来源) parts.push(`线索来源：${c.来源}`);
  if (c.摘要) parts.push(`已知情报：${c.摘要}`);
  if (c.相关主题) parts.push(`涉及方向：${c.相关主题}`);
  return `${parts.join('；')}。请推动这段探索剧情并视情况触发遭遇或新线索。`;
}

function buildShopQueryCommand(count = 3, filterHint = '') {
  const n = clampInt(count, 1, 10, 3);
  const hint = String(filterHint || '').trim();
  return [
    `[必要事实] 宿主正在查询系统商城货架，请严格列出 ${n} 件符合当前需求的新商品推荐${hint ? `（偏好：${hint}）` : ''}。`,
    `价格锚点请严格参考新经济体系：Lv.1 消耗品/小道具 100–300 积分；Lv.2 常规服饰/基础件 300–800 积分；Lv.3 进阶装备/药剂 800–1,800 积分；Lv.4 深度改造/契约 2,000–4,500 积分；Lv.5 终局奇物 5,000–10,000 积分。`,
  ].join('\n');
}

return { COMBAT_POSTURES, HYPNOSIS_TIERS, ANCHOR_STATES, STORY_STAGES, FANTASY_MODES, WORLD_EROTIC_TIERS, TERMINAL_MODES, DLC_THEME_CATALOG, NARRATIVE_PERSONS, NARRATIVE_LENGTH_PRESETS, ECONOMY_ANCHORS, WIZARD_PRESETS, normalizeFantasyMode, normalizeTerminalMode, describeWorldEroticLevel, rollD20, rollCombatClash, rollEscapeCheck, rollDailySelfControl, buildNarrativeDirective, buildStoryEngineDirective, buildWorldParamsDirective, buildFetishSliceDirective, buildActionChoiceRegexPreset, composeWizardProfileText, buildClueTriggerText, buildShopQueryCommand };
})();

// ---- lib/hq-action-choices.js ----
const { parseActionChoices, ActionChoicesEnhancer } = (() => {
// Section 12: Live 4-Action Choice Parser & Interactive Card Enhancer
// Parses `【行动抉择】\n[选项1]...\n[选项4]...` blocks in chat messages (and preview demos)
// and renders clickable choice cards that fill `#send_textarea` without auto-sending.

function parseActionChoices(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return null;

  const anchorMatch = text.match(/【\s*行动抉择\s*】/);
  if (!anchorMatch) return null;

  const tail = text.slice(anchorMatch.index + anchorMatch[0].length);
  const lines = tail.split('\n');
  const choices = [];
  const optionRe = /^\s*(?:\[\s*选项\s*([1-4])\s*\]|【\s*选项\s*([1-4])\s*】|选项\s*([1-4])\s*[:：]|([1-4])\s*[.、:：])\s*(.+)$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (choices.length >= 4) break;
      continue;
    }
    const m = trimmed.match(optionRe);
    if (m) {
      const idx = Number(m[1] || m[2] || m[3] || m[4]);
      const content = String(m[5] || '').trim();
      if (content && !choices.some((c) => c.index === idx)) {
        choices.push({ index: idx, label: `选项 ${idx}`, text: content });
      }
      if (choices.length >= 4) break;
    } else if (choices.length > 0 && /^【/.test(trimmed)) {
      break;
    }
  }

  if (choices.length < 2) return null;
  choices.sort((a, b) => a.index - b.index);
  return { header: '行动抉择', choices };
}

function hashText(s) {
  let h = 2166136261;
  const str = String(s || '');
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

class ActionChoicesEnhancer {
  constructor({ onPick = null, isEnabled = () => true, container = null } = {}) {
    this.onPick = onPick;
    this.isEnabled = isEnabled;
    this.container = container || (typeof document !== 'undefined' ? document : null);
    this.observer = null;
    this.rafId = 0;
  }

  clearAll(root = this.container) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll('.hq-action-choices')) {
      el.remove();
    }
    for (const hostEl of root.querySelectorAll('[data-hq-choices-hash]')) {
      delete hostEl.dataset.hqChoicesHash;
    }
  }

  scan(root = this.container) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    const enabled = typeof this.isEnabled === 'function' ? Boolean(this.isEnabled()) : true;
    if (!enabled) {
      this.clearAll(root);
      return 0;
    }

    const targets = root.querySelectorAll('.mes_text, .hq-preview-mes');
    let renderedCount = 0;

    for (const el of targets) {
      const parsed = parseActionChoices(el.textContent || '');
      const nextSibling = el.nextElementSibling;
      const existingPanel = nextSibling && nextSibling.classList?.contains('hq-action-choices') ? nextSibling : null;

      if (!parsed) {
        if (existingPanel) existingPanel.remove();
        delete el.dataset.hqChoicesHash;
        continue;
      }

      const sig = `${hashText(parsed.choices.map((c) => `${c.index}:${c.text}`).join('|'))}`;
      if (existingPanel && el.dataset.hqChoicesHash === sig) {
        renderedCount += 1;
        continue;
      }

      if (existingPanel) existingPanel.remove();
      const doc = el.ownerDocument || document;
      const panel = doc.createElement('div');
      panel.className = 'hq-action-choices';
      panel.setAttribute('data-hq-choices', String(parsed.choices.length));

      const head = doc.createElement('div');
      head.className = 'hq-action-choices-head';
      head.textContent = '行动抉择 · 点击填入输入框（不自动发送）';
      panel.appendChild(head);

      const grid = doc.createElement('div');
      grid.className = 'hq-action-choices-grid';

      for (const choice of parsed.choices) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'hq-action-choice-btn';
        btn.dataset.choiceIndex = String(choice.index);

        const badge = doc.createElement('span');
        badge.className = 'hq-action-choice-idx';
        badge.textContent = choice.label;

        const label = doc.createElement('strong');
        label.textContent = choice.text;

        btn.appendChild(badge);
        btn.appendChild(label);
        btn.addEventListener('click', () => {
          if (typeof this.onPick === 'function') {
            this.onPick(choice);
          }
        });
        grid.appendChild(btn);
      }

      panel.appendChild(grid);
      el.insertAdjacentElement('afterend', panel);
      el.dataset.hqChoicesHash = sig;
      renderedCount += 1;
    }

    return renderedCount;
  }

  scheduleScan() {
    if (this.rafId) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = 0;
        this.scan();
      });
    } else {
      this.scan();
    }
  }

  start() {
    this.scan();
    if (typeof MutationObserver !== 'function' || this.observer) return;
    const observeTarget = (this.container && this.container.querySelector?.('#chat'))
      || (typeof document !== 'undefined' ? document.body : null);
    if (!observeTarget) return;
    this.observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => {
        const el = m.target;
        return !(el && el.closest && el.closest('.hq-action-choices'));
      });
      if (relevant) this.scheduleScan();
    });
    this.observer.observe(observeTarget, { childList: true, subtree: true, characterData: true });
  }

  dispose() {
    if (this.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.clearAll();
  }
}

return { parseActionChoices, ActionChoicesEnhancer };
})();

// ---- lib/hq-perspective-snapshot.js ----
const { PERSPECTIVE_SNAPSHOT_VERSION, buildPerspectiveSnapshotV1 } = (() => {
// P2: Pure plugin-owned read-only PerspectiveSnapshot/1.0 builder.
// Reads ONLY plugin store snapshot/state; never reads MVU/card, DOM, or random clocks.

const PERSPECTIVE_SNAPSHOT_VERSION = 'perspective-snapshot/1.0';

function psObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function psArr(v) {
  return Array.isArray(v) ? v : [];
}

function psStr(v) {
  return typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim());
}

function psNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function psClamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function psRound(n, digits = 3) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function psHashText(text) {
  let hash = 2166136261;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function psClone(v) {
  return JSON.parse(JSON.stringify(v));
}

function psFreeze(v) {
  if (v && typeof v === 'object') {
    for (const child of Object.values(v)) psFreeze(child);
    Object.freeze(v);
  }
  return v;
}

function psMapStage(stageText, pregActive, pregWeeks) {
  const s = psStr(stageText);
  if (/临月|临产|极满|扩张期|term/i.test(s)) return 'term';
  if (pregActive) {
    return Number.isFinite(pregWeeks) && pregWeeks >= 37 ? 'term' : 'pregnant';
  }
  if (/孕|妊娠|pregnant/i.test(s)) return 'pregnant';
  if (/孵化|幼虫|虫胎|hatch/i.test(s)) return 'hatch';
  if (/虫卵|虫精|虫姦|insect/i.test(s)) return 'insect';
  if (/精液|灌精|积存|semen/i.test(s)) return 'semen';
  return 'rest';
}

function psMapShapeSemantics(stage, pregWeeks) {
  if (stage === 'term') return 'term';
  if (stage === 'pregnant') {
    if (Number.isFinite(pregWeeks) && pregWeeks >= 28) return 'term';
    if (Number.isFinite(pregWeeks) && pregWeeks >= 13) return 'mid';
    return 'early';
  }
  if (stage === 'rest') return 'rest';
  return 'early';
}

function psInferLiquidType(name) {
  const s = psStr(name);
  if (/羊水/.test(s)) return 'amniotic';
  if (/虫精/.test(s)) return 'insect_semen';
  if (/精/.test(s)) return 'semen';
  if (/黏液|分泌/.test(s)) return 'mucus';
  return s ? 'other' : 'none';
}

function psNormalizeContent(item, idx) {
  const row = psObj(item) || {};
  const label = psStr(row.名称 || row.label) || `内容物-${idx + 1}`;
  const rawCount = psNum(row.数量);
  const vol = psNum(row.体积 ?? row.volume_ml);
  const size = psNum(row.尺寸 ?? row.大小);
  return {
    id: psStr(row.id || row.编号) || `content-${String(idx + 1).padStart(2, '0')}`,
    type: psStr(row.类型 || (/卵|蛋/.test(label) ? 'egg' : /虫|幼虫/.test(label) ? 'worm' : /胎/.test(label) ? 'embryo' : 'other')),
    label,
    count: rawCount == null ? null : Math.max(0, Math.round(rawCount)),
    volume_ml: vol == null ? null : Math.max(0, vol),
    size_mm: size == null ? null : Math.max(0, size),
    attachment: /内壁|附着/.test(`${psStr(row.说明)} ${psStr(row.状态)}`) ? 'wall' : 'free',
    color: psStr(row.颜色) || null,
  };
}

function buildPerspectiveSnapshotV1(input = {}, options = {}) {
  const isStoreSnap = Boolean(psObj(input) && psObj(input.state) && (input.store_schema || input.chat_id || Number.isInteger(input.revision)));
  const state = isStoreSnap ? input.state : (psObj(input) || {});
  const hostObj = psObj(state.宿主) || (psObj(state.身体) ? state : {});
  const body = psObj(hostObj.身体) || {};
  const uterus = psObj(body.子宫) || {};
  const preg = psObj(uterus.怀孕) || {};
  const parts = psObj(body.部位) || {};
  const vagina = psObj(parts.小穴) || {};

  const fieldSources = {};
  const missingFields = [];
  const sourceConflicts = psArr(options.sourceConflicts).map((x) => psClone(x));
  const contradictions = [];

  const devRaw = psNum(uterus.开发度);
  const development = devRaw == null ? null : psClamp(devRaw, 0, 100);
  fieldSources['uterus.development'] = devRaw != null ? 'plugin' : 'missing';
  if (devRaw == null) missingFields.push('uterus.development');

  const capRaw = psNum(uterus.容量);
  const capacityMl = capRaw != null ? Math.max(1, capRaw) : null;
  fieldSources['uterus.capacity_ml'] = capRaw != null ? 'plugin' : 'missing';
  if (capRaw == null) missingFields.push('uterus.capacity_ml');

  const curRaw = psNum(uterus.当前内容量);
  const currentMl = curRaw != null ? Math.max(0, curRaw) : null;
  fieldSources['uterus.current_ml'] = curRaw != null ? 'plugin' : 'missing';
  if (curRaw == null) missingFields.push('uterus.current_ml');

  const pregStateText = psStr(preg.状态);
  const stageRawText = psStr(uterus.阶段);
  let pregActive = null;
  if (pregStateText) {
    pregActive = !/^(未孕|无孕|false|no|无)$/i.test(pregStateText);
    fieldSources['pregnancy.active'] = 'plugin';
  } else if (stageRawText) {
    if (/未孕|静息|基础|未开发|精液|虫卵/.test(stageRawText)) {
      pregActive = false;
      fieldSources['pregnancy.active'] = 'plugin-derived';
    } else if (/孕|妊娠|临月/.test(stageRawText)) {
      pregActive = true;
      fieldSources['pregnancy.active'] = 'plugin-derived';
    }
  }
  if (pregActive === null) {
    fieldSources['pregnancy.active'] = 'missing';
    missingFields.push('pregnancy.active');
  }

  const weeksRaw = psNum(preg.孕周);
  const pregWeeks = weeksRaw != null ? Math.max(0, weeksRaw) : null;
  fieldSources['pregnancy.weeks'] = weeksRaw != null ? 'plugin' : 'missing';
  if (weeksRaw == null) missingFields.push('pregnancy.weeks');

  if (pregActive === false && pregWeeks !== null && pregWeeks > 0) {
    contradictions.push({
      field: 'pregnancy.weeks',
      reason: 'contradictory_pregnancy',
      active: false,
      weeks: pregWeeks,
      note: '妊娠标记为未孕，但存在大于 0 的孕周数值；原值保留。',
    });
  }

  const stage = stageRawText || pregActive !== null
    ? psMapStage(stageRawText, pregActive === true, pregWeeks)
    : 'rest';
  fieldSources['uterus.stage'] = stageRawText ? 'plugin' : (pregActive !== null ? 'plugin-derived' : 'missing');
  if (!stageRawText && pregActive === null) missingFields.push('uterus.stage');

  const shapeSemantics = psMapShapeSemantics(stage, pregWeeks);
  fieldSources['uterus.shape_semantics'] = fieldSources['uterus.stage'] === 'missing' ? 'default' : 'plugin-derived';

  const rawLiquids = psArr(uterus.液体);
  const liquidLayers = rawLiquids
    .map((item, idx) => {
      const r = psObj(item) || {};
      const vol = psNum(r.容量);
      return {
        id: psStr(r.id) || `liquid-${String(idx + 1).padStart(2, '0')}`,
        label: psStr(r.名称) || '液体',
        volume_ml: vol == null ? null : Math.max(0, vol),
        color: psStr(r.颜色) || null,
        type: psInferLiquidType(r.名称),
      };
    })
    .filter((l) => l.volume_ml !== null || l.label !== '液体');

  const explicitLiquidSum = liquidLayers.reduce((s, l) => s + (l.volume_ml || 0), 0);
  const directLiquid = psNum(uterus.液体量ml);
  let liquidVolume = null;
  if (rawLiquids.length > 0 && liquidLayers.some((l) => l.volume_ml !== null)) {
    liquidVolume = psRound(explicitLiquidSum, 1);
    fieldSources['liquid.volume_ml'] = 'plugin';
  } else if (directLiquid !== null) {
    liquidVolume = psRound(Math.max(0, directLiquid), 1);
    fieldSources['liquid.volume_ml'] = 'plugin';
  } else if (currentMl !== null) {
    liquidVolume = psRound(currentMl, 1);
    fieldSources['liquid.volume_ml'] = 'plugin-derived';
  } else {
    fieldSources['liquid.volume_ml'] = 'missing';
    missingFields.push('liquid.volume_ml');
  }

  if (liquidVolume !== null && currentMl !== null && liquidVolume > currentMl) {
    contradictions.push({
      field: 'liquid.volume_ml',
      reason: 'liquid_exceeds_total',
      liquid_volume_ml: liquidVolume,
      uterus_current_ml: currentMl,
      note: '液体量大于子宫当前总占据量；按合同保留原值并上报告矛盾。',
    });
  }

  if (currentMl !== null && capacityMl !== null && currentMl > capacityMl) {
    contradictions.push({
      field: 'uterus.current_ml',
      reason: 'capacity_overflow',
      current_ml: currentMl,
      capacity_ml: capacityMl,
      note: '子宫当前占据量超过当前容量上限；保留实际值不裁切。',
    });
  }

  const contents = psArr(uterus.内容物).map((item, idx) => psNormalizeContent(item, idx));

  const liquidColor = psStr(uterus.图形?.液体色 || uterus.液体色) || liquidLayers.find((l) => l.color)?.color || '#c97a95';
  const weightKg = psNum(uterus.内容物重量);
  const occRatio = currentMl != null && capacityMl != null ? psRound(psClamp(currentMl / capacityMl, 0, 1), 3) : null;
  const overflowMl = currentMl != null && capacityMl != null ? psRound(Math.max(0, currentMl - capacityMl), 1) : 0;
  const fetusCountNum = pregActive ? Math.max(1, Math.round(psNum(preg.胎数) || 1)) : 0;
  const explicitHyper = psNum(uterus.超限比例 ?? uterus.hyper_ratio);
  let hyperRatio = null;
  if (explicitHyper !== null) {
    hyperRatio = psRound(psClamp(explicitHyper, 0, 1), 3);
    fieldSources['uterus.hyper_ratio'] = 'plugin';
  } else if (capacityMl !== null || currentMl !== null || pregActive !== null || pregWeeks !== null || stageRawText !== '') {
    const ovfRatio = capacityMl !== null && overflowMl > 0 ? psClamp(overflowMl / capacityMl, 0, 1) : 0;
    const multiRatio = pregActive === true && pregWeeks !== null && pregWeeks >= 32 && fetusCountNum >= 2
      ? psClamp((pregWeeks - 30) / 12, 0.15, 1)
      : 0;
    const stageHyper = /超限|超巨|极膨|hyper/i.test(stageRawText) ? 0.5 : 0;
    hyperRatio = psRound(psClamp(Math.max(ovfRatio, multiRatio, stageHyper), 0, 1), 3);
    fieldSources['uterus.hyper_ratio'] = 'plugin-derived';
  } else {
    fieldSources['uterus.hyper_ratio'] = 'missing';
  }

  let fillRatio = null;
  if (liquidVolume !== null && capacityMl !== null) {
    fillRatio = psRound(psClamp(liquidVolume / capacityMl, 0, 1), 3);
    fieldSources['liquid.fill_ratio'] = 'plugin-derived';
  } else {
    fieldSources['liquid.fill_ratio'] = 'missing';
  }

  const vaginaDevRaw = psNum(vagina.开发度);
  const vaginaDev = vaginaDevRaw == null ? null : psClamp(vaginaDevRaw, 0, 100);
  fieldSources['vaginal_wall.development'] = vaginaDevRaw != null ? 'plugin' : 'missing';
  const vaginalWall = vaginaDev != null ? {
    left: {
      development: vaginaDev,
      rest_gap_mm: psRound(0.3 + (vaginaDev / 100) * 1.5, 2),
      fold_count: Math.round(4 + vaginaDev / 10),
      fold_strength: psRound(0.15 + (vaginaDev / 100) * 0.55, 2),
      phase: 0,
    },
    right: {
      development: vaginaDev,
      rest_gap_mm: psRound(0.3 + (vaginaDev / 100) * 1.5, 2),
      fold_count: Math.round(4 + vaginaDev / 10),
      fold_strength: psRound(0.15 + (vaginaDev / 100) * 0.55, 2),
      phase: 0.5,
    },
  } : {};

  const cervixObj = psObj(uterus.子宫口);
  const cervixOpeningStr = psStr(cervixObj?.开合 || uterus.宫口状态);
  const cervixStateStr = psStr(cervixObj?.状态 || uterus.宫口状态);
  const cervixOpeningMm = psNum(cervixObj?.开合);
  let cervixOpeningRatio = null;
  if (cervixObj || uterus.宫口状态) {
    if (cervixOpeningMm !== null) {
      cervixOpeningRatio = psRound(psClamp(cervixOpeningMm > 10 ? cervixOpeningMm / 100 : cervixOpeningMm / 10, 0, 1), 3);
    } else if (/全开|撑开|大开|插入/.test(`${cervixStateStr} ${cervixOpeningStr}`)) {
      cervixOpeningRatio = 0.9;
    } else if (/扩张|微开|频繁开合|开/.test(`${cervixStateStr} ${cervixOpeningStr}`)) {
      cervixOpeningRatio = 0.45;
    } else if (/软/.test(cervixStateStr)) {
      cervixOpeningRatio = 0.25;
    } else {
      cervixOpeningRatio = 0;
    }
    fieldSources['cervix.opening_ratio'] = 'plugin-derived';
  } else {
    fieldSources['cervix.opening_ratio'] = 'missing';
  }
  const cervix = (cervixObj || uterus.宫口状态) ? {
    state: /扩张|全开|撑开|微开|开/.test(`${cervixStateStr} ${cervixOpeningStr}`) ? 'open' : (/软/.test(cervixStateStr) ? 'soft' : 'closed'),
    opening_mm: cervixOpeningMm,
    opening_ratio: cervixOpeningRatio,
    label: cervixOpeningStr || cervixStateStr || '闭合',
  } : {};

  const ovaryObj = psObj(uterus.卵巢);
  const ovary = ovaryObj ? {
    state: /改造|肥大|活跃/.test(psStr(ovaryObj.状态)) ? 'remodeling' : 'normal',
    note: psStr(ovaryObj.描述),
  } : {};

  const innerWallObj = psObj(uterus.内壁);
  const innerWall = innerWallObj ? {
    state: /增厚|充血|翻出/.test(psStr(innerWallObj.状态)) ? 'thickened' : 'normal',
    adhesion: psStr(innerWallObj.附着),
    note: psStr(innerWallObj.描述),
  } : {};

  const revision = Number.isSafeInteger(options.revision) && options.revision > 0
    ? options.revision
    : (Number.isSafeInteger(input?.revision) && input.revision > 0 ? input.revision : 1);

  const chatId = psStr(options.chatId || input?.chat_id || input?.identity?.chatId) || 'unknown-chat';
  const characterId = psStr(options.characterId || hostObj.姓名) || 'unknown-character';
  const capturedAt = psStr(options.capturedAt || input?.updated_at) || '1970-01-01T00:00:00.000Z';
  const revisionOrigin = options.revisionOrigin === 'fixture' ? 'fixture' : 'store';

  const sourceGroups = {
    uterus: Object.keys(uterus).length > 0 ? 'plugin' : 'none',
    vaginal_wall: vaginaDev != null ? 'plugin-derived' : 'none',
    cervix: Object.keys(cervix).length > 0 ? 'plugin' : 'none',
    ovary: Object.keys(ovary).length > 0 ? 'plugin' : 'none',
    inner_wall: Object.keys(innerWall).length > 0 ? 'plugin' : 'none',
    liquid: liquidVolume != null && (liquidVolume > 0 || rawLiquids.length > 0 || curRaw != null) ? (fieldSources['liquid.volume_ml'] === 'plugin-derived' ? 'plugin-derived' : 'plugin') : 'none',
    contents: contents.length > 0 ? 'plugin' : 'none',
    pregnancy: (pregActive !== null || pregWeeks !== null) ? (fieldSources['pregnancy.active'] === 'plugin-derived' ? 'plugin-derived' : 'plugin') : 'none',
  };

  const payload = {
    interface_version: PERSPECTIVE_SNAPSHOT_VERSION,
    chat_id: chatId,
    character_id: characterId,
    revision,
    captured_at: capturedAt,
    source: {
      store: 'plugin',
      store_schema: psStr(input?.store_schema) || 'hq-store/2.0',
      store_revision: revision,
      revision_origin: revisionOrigin,
      migration: options.migration ?? input?.migration ?? null,
    },
    anatomy_variant: psStr(options.anatomyVariant) || 'front-default',
    uterus: {
      stage,
      shape_semantics: shapeSemantics,
      ...(development !== null ? { development } : {}),
      ...(capacityMl !== null ? { capacity_ml: psRound(capacityMl, 1) } : {}),
      ...(currentMl !== null ? { current_ml: psRound(currentMl, 1) } : {}),
      capacity_overflow_ml: overflowMl,
      ...(occRatio !== null ? { occupancy_ratio: occRatio } : {}),
      ...(hyperRatio !== null ? { hyper_ratio: hyperRatio } : {}),
      ...(weightKg !== null ? { content_weight_kg: weightKg } : {}),
    },
    vaginal_wall: vaginalWall,
    cervix,
    ovary,
    inner_wall: innerWall,
    liquid: {
      ...(liquidVolume !== null ? { volume_ml: liquidVolume } : {}),
      ...(fillRatio !== null ? { fill_ratio: fillRatio } : {}),
      type: liquidLayers[0]?.type || (liquidVolume && liquidVolume > 0 ? 'other' : 'none'),
      color: liquidColor,
      layers: liquidLayers,
    },
    contents,
    pregnancy: {
      ...(pregActive !== null ? { active: pregActive } : {}),
      ...(pregWeeks !== null ? { weeks: pregWeeks } : {}),
      fetus_count: fetusCountNum,
    },
    colliders: psArr(options.colliders ?? uterus.碰撞体)
      .map((c, idx) => {
        const rObj = psObj(c) || {};
        const a = Array.isArray(rObj.a) && rObj.a.length >= 2 && psNum(rObj.a[0]) !== null && psNum(rObj.a[1]) !== null
          ? [psNum(rObj.a[0]), psNum(rObj.a[1])]
          : (psNum(rObj.x) !== null && psNum(rObj.y) !== null ? [psNum(rObj.x), psNum(rObj.y)] : null);
        const radius = psNum(rObj.radius);
        if (!a || radius === null || radius <= 0) return null;
        const kind = rObj.kind === 'capsule' ? 'capsule' : 'circle';
        const b = kind === 'capsule' && Array.isArray(rObj.b) && rObj.b.length >= 2 && psNum(rObj.b[0]) !== null && psNum(rObj.b[1]) !== null
          ? [psNum(rObj.b[0]), psNum(rObj.b[1])]
          : null;
        return {
          id: psStr(rObj.id) || `collider-${idx + 1}`,
          kind,
          a,
          b,
          radius,
          source: rObj.source === 'scene' ? 'scene' : 'gear',
          enabled: rObj.enabled !== false,
        };
      })
      .filter(Boolean),
    field_sources: fieldSources,
    source_groups: sourceGroups,
    missing_fields: [...new Set(missingFields)].sort(),
    source_conflicts: sourceConflicts,
    contradictions,
  };

  const snapshotId = `ps-${psHashText(JSON.stringify(payload))}`;
  return psFreeze({ ...payload, snapshot_id: snapshotId });
}

return { PERSPECTIVE_SNAPSHOT_VERSION, buildPerspectiveSnapshotV1 };
})();

// ---- lib/hq-migration.js ----
const { MIGRATION_BACKUP_PREFIX, hashMigrationSource, previewMigration, commitMigrationToHQStore, commitMigrationToLegacyStore, rollbackLegacyMigration, getMigrationBackup } = (() => {
// P3: One-time read-only migration preview, atomic commit, backup, and rollback.
// Not a dual-write bridge; unknown or ambiguous fields are reported explicitly without zero-filling.



const MIGRATION_BACKUP_PREFIX = 'hq_migration_backup_v1:';
const MIG_MAX_OPS_PER_BATCH = 40;

const migIsObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const migStr = (v) => (v == null ? '' : String(v).trim());

function migHashText(text) {
  let hash = 2166136261;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function migCanonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(migCanonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${migCanonical(v[k])}`).join(',')}}`;
}

function hashMigrationSource(raw) {
  const normalized = typeof raw === 'string' ? raw : migCanonical(raw ?? {});
  return `mig-${migHashText(normalized)}`;
}

function migGetPath(root, pointerPath) {
  const parts = String(pointerPath || '').replace(/^\//, '').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function migSetPath(root, pointerPath, value) {
  const parts = String(pointerPath || '').replace(/^\//, '').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '__proto__' || p === 'prototype' || p === 'constructor')) return false;
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (!migIsObj(cur[p]) && !Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = cloneJSON(value);
  return true;
}

function migParseStrictNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false, reason: '非有限数字' };
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return { ok: false, reason: '空文本' };
    // Reject range/approximate values such as "50~55", "约160", "未知"
    if (/[~～约大概左右待定未记录?]/.test(s)) return { ok: false, reason: '含模糊或区间表述，无法自动判定唯一数值' };
    const m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*(?:cm|kg|ml|岁|次|点|%)?$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return { ok: true, value: n };
    }
    return { ok: false, reason: `无法解析为明确数值：「${s.slice(0, 32)}」` };
  }
  return { ok: false, reason: '类型既非数字也非可解析字符串' };
}

function migNormalizePeople(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter(Boolean).map((p, idx) => {
    const obj = migIsObj(p) ? p : { 人物: String(p) };
    const imp = ['核心', '重要', '阶段'].includes(obj.重要度) ? obj.重要度 : '重要';
    return {
      id: migStr(obj.id || `npc-mig-${idx}`).slice(0, 80),
      人物: migStr(obj.人物 || obj.姓名 || obj.名字 || obj.名称 || `人物${idx + 1}`).slice(0, 80),
      身份: migStr(obj.身份 || obj.关系 || '').slice(0, 120),
      重要度: imp,
      在场: Boolean(obj.在场),
      锁定: Boolean(obj.锁定),
      好感: Math.max(-100, Math.min(100, Number.isFinite(Number(obj.好感)) ? Number(obj.好感) : 0)),
      支配: Math.max(-100, Math.min(100, Number.isFinite(Number(obj.支配)) ? Number(obj.支配) : 0)),
      疑虑: Math.max(0, Math.min(100, Number.isFinite(Number(obj.疑虑)) ? Number(obj.疑虑) : 0)),
      描述: migStr(obj.描述 || '').slice(0, 1000),
    };
  }).slice(0, 100);
}

function migNormalizeFetishes(rawList, legacyTags) {
  if (Array.isArray(rawList)) {
    return rawList.filter(Boolean).map((item, idx) => {
      if (typeof item === 'string') {
        return { id: `fet-mig-${idx}`, 名称: item.slice(0, 80), 类别: '迁移标签', 等级: 0, 经验: 0, 关联行为: [], 描述: '从旧档案迁移的性癖条目' };
      }
      const lv = Math.max(0, Math.min(5, Math.round(Number(item.等级) || 0)));
      const exp = Math.max(0, Number.isFinite(Number(item.经验)) ? Number(item.经验) : lv * 20);
      return {
        id: migStr(item.id || `fet-mig-${idx}`).slice(0, 80),
        名称: migStr(item.名称 || `性癖${idx + 1}`).slice(0, 80),
        类别: migStr(item.类别 || '综合').slice(0, 40),
        等级: lv,
        经验: exp,
        关联行为: Array.isArray(item.关联行为) ? item.关联行为.map(String).slice(0, 20) : [],
        描述: migStr(item.描述 || '').slice(0, 600),
      };
    }).slice(0, 80);
  }
  if (Array.isArray(legacyTags)) {
    return legacyTags.filter(Boolean).map((tag, idx) => ({
      id: `fet-tag-${idx}`,
      名称: migStr(tag).slice(0, 80),
      类别: '迁移标签',
      等级: 1,
      经验: 20,
      关联行为: [],
      描述: '从旧关系标签迁移的性癖条目。',
    })).slice(0, 80);
  }
  return null;
}

function previewMigration({
  sourceType = 'auto',
  legacyData,
  targetState = {},
  targetRevision = 0,
  lastMigrationDigest = '',
} = {}) {
  let rootObj = legacyData;
  if (typeof legacyData === 'string') {
    const trimmed = legacyData.trim();
    if (!trimmed) return { ok: false, error: '导入内容为空，请读取卡内变量或粘贴旧存档 JSON。' };
    try {
      rootObj = JSON.parse(trimmed);
    } catch (error) {
      return { ok: false, error: `JSON 解析失败：${error.message}` };
    }
  }
  if (!migIsObj(rootObj)) return { ok: false, error: '导入根数据必须是 JSON 对象。' };

  let detectedType = sourceType;
  let source = rootObj;
  if (migIsObj(rootObj.stat_data)) {
    detectedType = 'mvu';
    source = rootObj.stat_data;
  } else if (migIsObj(rootObj.state) && rootObj.chatId) {
    detectedType = 'legacy_plugin';
    source = rootObj.state;
  } else if (detectedType === 'auto') {
    detectedType = (source.宿主?.关系 || source.系统?.商店 || !source.宿主?.社交) ? 'mvu' : 'legacy_plugin';
  }

  const sourceDigest = hashMigrationSource(source);
  const alreadyImported = Boolean(lastMigrationDigest && lastMigrationDigest === sourceDigest);

  const mapped = [];
  const ambiguous = [];
  const unknown = [];
  const dropped = [];
  const consumedSrcPaths = new Set();

  function addMap(from, to, value, transform = 'direct') {
    consumedSrcPaths.add(from);
    const previous = migGetPath(targetState, to);
    const prevCanon = previous === undefined ? undefined : migCanonical(previous);
    const nextCanon = migCanonical(value);
    const changed = prevCanon !== nextCanon;
    mapped.push({
      from,
      to,
      op: 'set',
      value: cloneJSON(value),
      previous: previous === undefined ? null : cloneJSON(previous),
      changed,
      transform,
    });
  }

  function addAmbiguous(from, to, rawValue, reason) {
    consumedSrcPaths.add(from);
    ambiguous.push({ from, to, rawValue: cloneJSON(rawValue), reason });
  }

  function addDropped(from, reason) {
    consumedSrcPaths.add(from);
    dropped.push({ from, reason });
  }

  const host = migIsObj(source.宿主) ? source.宿主 : {};
  const sys = migIsObj(source.系统) ? source.系统 : {};
  const world = migIsObj(source.世界) ? source.世界 : {};

  // 1. 宿主基础档案
  for (const key of ['姓名', '身份', '外貌', '内心']) {
    if (host[key] !== undefined && host[key] !== null) {
      addMap(`宿主.${key}`, `/宿主/${key}`, migStr(host[key]).slice(0, 2000));
    }
  }
  if (host.性别 !== undefined && host.性别 !== null) {
    const g = migStr(host.性别);
    const allowed = ['未定', '男', '女', '双性', '其他'];
    if (allowed.includes(g)) addMap('宿主.性别', '/宿主/性别', g);
    else addAmbiguous('宿主.性别', '/宿主/性别', host.性别, `枚举不匹配（期望 ${allowed.join('/')}），未强制改写`);
  }
  if (host.年龄 !== undefined && host.年龄 !== null) {
    const parsed = migParseStrictNumber(host.年龄);
    if (!parsed.ok) addAmbiguous('宿主.年龄', '/宿主/年龄', host.年龄, parsed.reason);
    else if (!Number.isSafeInteger(parsed.value) || (parsed.value !== 0 && parsed.value < 18) || parsed.value > 99999) {
      addAmbiguous('宿主.年龄', '/宿主/年龄', host.年龄, '年龄须为 0(未设定) 或 18–99999 整数，已拒绝隐式归零');
    } else addMap('宿主.年龄', '/宿主/年龄', parsed.value);
  }
  if (host.等级 !== undefined && host.等级 !== null) {
    const parsed = migParseStrictNumber(host.等级);
    if (!parsed.ok || parsed.value < 1 || parsed.value > 99) addAmbiguous('宿主.等级', '/宿主/等级', host.等级, parsed.reason || '等级超出 1–99 范围');
    else addMap('宿主.等级', '/宿主/等级', Math.round(parsed.value));
  }
  for (const vital of ['体力', '精神']) {
    if (host[vital] !== undefined && host[vital] !== null) {
      const parsed = migParseStrictNumber(host[vital]);
      if (!parsed.ok || parsed.value < 0 || parsed.value > 100) addAmbiguous(`宿主.${vital}`, `/宿主/${vital}`, host[vital], parsed.reason || `${vital}超出 0–100 范围`);
      else addMap(`宿主.${vital}`, `/宿主/${vital}`, parsed.value);
    }
  }

  // 2. 宿主.身体
  const body = migIsObj(host.身体) ? host.身体 : {};
  if (body.敏感度 !== undefined && body.敏感度 !== null) {
    const p = migParseStrictNumber(body.敏感度);
    if (p.ok && p.value >= 0 && p.value <= 100) addMap('宿主.身体.敏感度', '/宿主/身体/敏感度', p.value);
    else addAmbiguous('宿主.身体.敏感度', '/宿主/身体/敏感度', body.敏感度, p.reason || '敏感度超出 0–100');
  }
  if (body.身体变化 !== undefined && body.身体变化 !== null) {
    addMap('宿主.身体.身体变化', '/宿主/身体/身体变化', migStr(body.身体变化).slice(0, 2000));
  }
  const bdata = migIsObj(body.身体数据) ? body.身体数据 : {};
  for (const tkey of ['体型', '性器官', '腹部', '描述']) {
    if (bdata[tkey] !== undefined && bdata[tkey] !== null) addMap(`宿主.身体.身体数据.${tkey}`, `/宿主/身体/身体数据/${tkey}`, migStr(bdata[tkey]).slice(0, 2000));
  }
  const baseSrc = migIsObj(bdata.基础) ? bdata.基础 : bdata;
  const basePrefix = migIsObj(bdata.基础) ? '宿主.身体.身体数据.基础' : '宿主.身体.身体数据';
  const metricBounds = { 身高: [100, 250], 体重: [25, 250], 胸围: [40, 200], 腰围: [30, 200], 臀围: [40, 220], 腹围: [30, 220] };
  for (const [mkey, [lo, hi]] of Object.entries(metricBounds)) {
    if (baseSrc[mkey] !== undefined && baseSrc[mkey] !== null) {
      const p = migParseStrictNumber(baseSrc[mkey]);
      if (p.ok && p.value >= lo && p.value <= hi) addMap(`${basePrefix}.${mkey}`, `/宿主/身体/身体数据/基础/${mkey}`, p.value);
      else addAmbiguous(`${basePrefix}.${mkey}`, `/宿主/身体/身体数据/基础/${mkey}`, baseSrc[mkey], p.reason || `数值超出 [${lo}, ${hi}]`);
    }
  }
  if (baseSrc.罩杯 !== undefined && baseSrc.罩杯 !== null) {
    const cup = migStr(baseSrc.罩杯);
    if (cup && cup.length <= 10) addMap(`${basePrefix}.罩杯`, '/宿主/身体/身体数据/基础/罩杯', cup);
    else addAmbiguous(`${basePrefix}.罩杯`, '/宿主/身体/身体数据/基础/罩杯', baseSrc.罩杯, '罩杯格式过长或为空');
  }

  // 子宫 & 体液.子宫
  const uterus = migIsObj(body.子宫) ? body.子宫 : {};
  const fluidUterus = migIsObj(body.体液?.子宫) ? body.体液.子宫 : {};
  if (uterus.阶段 !== undefined) addMap('宿主.身体.子宫.阶段', '/宿主/身体/子宫/阶段', migStr(uterus.阶段));
  if (uterus.开发度 !== undefined) {
    const p = migParseStrictNumber(uterus.开发度);
    if (p.ok && p.value >= 0 && p.value <= 100) addMap('宿主.身体.子宫.开发度', '/宿主/身体/子宫/开发度', p.value);
    else addAmbiguous('宿主.身体.子宫.开发度', '/宿主/身体/子宫/开发度', uterus.开发度, p.reason || '开发度超出 0–100');
  }
  if (uterus.描述 !== undefined) addMap('宿主.身体.子宫.描述', '/宿主/身体/子宫/描述', migStr(uterus.描述).slice(0, 2000));
  if (uterus.宫口状态 !== undefined) addMap('宿主.身体.子宫.宫口状态', '/宿主/身体/子宫/宫口状态', migStr(uterus.宫口状态));
  if (uterus.图形?.液体色 !== undefined || uterus.液体色 !== undefined) {
    const col = migStr(uterus.图形?.液体色 || uterus.液体色);
    if (/^#[0-9a-f]{3,8}$/i.test(col)) addMap('宿主.身体.子宫.液体色', '/宿主/身体/子宫/液体色', col);
  }
  const rawCap = uterus.容量 ?? fluidUterus.上限;
  if (rawCap !== undefined && rawCap !== null) {
    const capFrom = uterus.容量 !== undefined ? '宿主.身体.子宫.容量' : '宿主.身体.体液.子宫.上限';
    if (uterus.容量 !== undefined && fluidUterus.上限 !== undefined && Number(uterus.容量) !== Number(fluidUterus.上限)) {
      addAmbiguous(capFrom, '/宿主/身体/子宫/容量', { 子宫容量: uterus.容量, 体液上限: fluidUterus.上限 }, '子宫.容量 与 体液.子宫.上限 存在冲突，需人工选择');
    } else {
      const p = migParseStrictNumber(rawCap);
      if (p.ok && p.value >= 5 && p.value <= 20000) addMap(capFrom, '/宿主/身体/子宫/容量', p.value);
      else addAmbiguous(capFrom, '/宿主/身体/子宫/容量', rawCap, p.reason || '子宫容量超出 [5, 20000]');
    }
  }
  const rawCur = uterus.当前内容量 ?? fluidUterus.当前;
  if (rawCur !== undefined && rawCur !== null) {
    const curFrom = uterus.当前内容量 !== undefined ? '宿主.身体.子宫.当前内容量' : '宿主.身体.体液.子宫.当前';
    if (uterus.当前内容量 !== undefined && fluidUterus.当前 !== undefined && Number(uterus.当前内容量) !== Number(fluidUterus.当前)) {
      addAmbiguous(curFrom, '/宿主/身体/子宫/当前内容量', { 当前内容量: uterus.当前内容量, 体液当前: fluidUterus.当前 }, '子宫.当前内容量 与 体液.子宫.当前 存在冲突');
    } else {
      const p = migParseStrictNumber(rawCur);
      if (p.ok && p.value >= 0 && p.value <= 20000) addMap(curFrom, '/宿主/身体/子宫/当前内容量', p.value);
      else addAmbiguous(curFrom, '/宿主/身体/子宫/当前内容量', rawCur, p.reason || '当前内容量超出 [0, 20000]');
    }
  }
  if (body.部位) {
    const knownParts = new Set(BODY_PART_SPECS.map((s) => s.key));
    for (const partName of Object.keys(body.部位)) {
      if (!knownParts.has(partName)) unknown.push({ path: `宿主.身体.部位.${partName}`, reason: 'BLACK_QUEEN_P2 暂未单独登记此部位叶子' });
      else unknown.push({ path: `宿主.身体.部位.${partName}`, reason: '部位明细留作扩展只读对照（当前 P2 合同未扁平写入）' });
      consumedSrcPaths.add(`宿主.身体.部位.${partName}`);
    }
  }

  // 3. 宿主.衣饰
  const clothes = migIsObj(host.衣饰) ? host.衣饰 : {};
  if (clothes.整体 !== undefined && clothes.整体 !== null) addMap('宿主.衣饰.整体', '/宿主/衣饰/整体', migStr(clothes.整体));
  for (const [cat, slotList] of Object.entries(CLOTHES_SLOT_SPECS)) {
    const srcCat = migIsObj(clothes[cat]) ? clothes[cat] : null;
    if (!srcCat) continue;
    const validSlots = new Set(slotList);
    for (const [slotName, slotVal] of Object.entries(srcCat)) {
      const srcPath = `宿主.衣饰.${cat}.${slotName}`;
      if (validSlots.has(slotName)) {
        addMap(srcPath, `/宿主/衣饰/${cat}/${slotName}`, migStr(slotVal || '无').slice(0, 200));
      } else {
        consumedSrcPaths.add(srcPath);
        unknown.push({ path: srcPath, reason: `未在 CLOTHES_SLOT_SPECS.${cat} 登记的槽位` });
      }
    }
  }

  // 4. 社交 / 关系（含人物列表与风评双轨）
  const rel = migIsObj(host.关系) ? host.关系 : {};
  const social = migIsObj(host.社交) ? host.社交 : {};
  const rawPeople = Array.isArray(social.人物列表) ? social.人物列表 : (Array.isArray(rel.人物列表) ? rel.人物列表 : null);
  if (rawPeople) {
    const srcKey = Array.isArray(social.人物列表) ? '宿主.社交.人物列表' : '宿主.关系.人物列表';
    addMap(srcKey, '/宿主/社交/人物列表', migNormalizePeople(rawPeople), 'normalize_people');
  }
  const repSrc = migIsObj(social.风评) ? social.风评 : (migIsObj(rel.风评) ? rel.风评 : null);
  if (repSrc) {
    if (migIsObj(repSrc.表世界) || migIsObj(repSrc.里世界)) {
      if (repSrc.表世界?.总体评价 !== undefined) addMap('宿主.社交.风评.表世界.总体评价', '/宿主/社交/风评/表世界/总体评价', migStr(repSrc.表世界.总体评价));
      if (repSrc.表世界?.身份标签 !== undefined) addMap('宿主.社交.风评.表世界.身份标签', '/宿主/社交/风评/表世界/身份标签', migStr(repSrc.表世界.身份标签));
      if (repSrc.表世界?.曝光度 !== undefined) {
        const p = migParseStrictNumber(repSrc.表世界.曝光度);
        if (p.ok && p.value >= 0 && p.value <= 100) addMap('宿主.社交.风评.表世界.曝光度', '/宿主/社交/风评/表世界/曝光度', p.value);
      }
      if (repSrc.里世界?.总体评价 !== undefined) addMap('宿主.社交.风评.里世界.总体评价', '/宿主/社交/风评/里世界/总体评价', migStr(repSrc.里世界.总体评价));
      if (repSrc.里世界?.暗面代号 !== undefined) addMap('宿主.社交.风评.里世界.暗面代号', '/宿主/社交/风评/里世界/暗面代号', migStr(repSrc.里世界.暗面代号));
      if (repSrc.里世界?.知名度 !== undefined) {
        const p = migParseStrictNumber(repSrc.里世界.知名度);
        if (p.ok && p.value >= 0 && p.value <= 100) addMap('宿主.社交.风评.里世界.知名度', '/宿主/社交/风评/里世界/知名度', p.value);
      }
      if (repSrc.掉马风险 !== undefined) {
        const p = migParseStrictNumber(repSrc.掉马风险);
        if (p.ok && p.value >= 0 && p.value <= 100) addMap('宿主.社交.风评.掉马风险', '/宿主/社交/风评/掉马风险', p.value);
      }
      if (repSrc.关联线索 !== undefined) addMap('宿主.社交.风评.关联线索', '/宿主/社交/风评/关联线索', migStr(repSrc.关联线索));
    } else {
      if (repSrc.社交 !== undefined) {
        addMap('宿主.关系.风评.社交', '/宿主/社交/风评/表世界/总体评价', migStr(repSrc.社交));
        addMap('宿主.关系.风评.社交', '/宿主/社交/风评/表世界/维度/公众日常', migStr(repSrc.社交));
      }
      if (repSrc.在校 !== undefined) addMap('宿主.关系.风评.在校', '/宿主/社交/风评/表世界/维度/职场与学校', migStr(repSrc.在校));
      if (repSrc.家庭 !== undefined) addMap('宿主.关系.风评.家庭', '/宿主/社交/风评/表世界/维度/家庭亲友', migStr(repSrc.家庭));
      if (repSrc.网络 !== undefined) {
        addMap('宿主.关系.风评.网络', '/宿主/社交/风评/里世界/总体评价', migStr(repSrc.网络));
        addMap('宿主.关系.风评.网络', '/宿主/社交/风评/里世界/维度/网络暗面', migStr(repSrc.网络));
      }
    }
  }

  // 5. 性癖与性经验
  const fetishList = migNormalizeFetishes(host.性癖?.列表, rel.性癖标签);
  if (fetishList) {
    addMap(host.性癖?.列表 ? '宿主.性癖.列表' : '宿主.关系.性癖标签', '/宿主/性癖/列表', fetishList, 'normalize_fetish');
  }
  const sexExp = migIsObj(host.性经验) ? host.性经验 : {};
  for (const numStat of ['人数', '次数', '高潮次数', '性交次数', '中出次数', '出轨性交次数', '虫姦次数', '兽姦次数']) {
    if (sexExp[numStat] !== undefined && sexExp[numStat] !== null) {
      const p = migParseStrictNumber(sexExp[numStat]);
      if (p.ok && p.value >= 0 && Number.isSafeInteger(Math.round(p.value))) addMap(`宿主.性经验.${numStat}`, `/宿主/性经验/${numStat}`, Math.round(p.value));
      else addAmbiguous(`宿主.性经验.${numStat}`, `/宿主/性经验/${numStat}`, sexExp[numStat], p.reason || '非合法非负整数');
    }
  }
  if (Array.isArray(sexExp.统计项)) {
    const cleanStats = sexExp.统计项.filter(Boolean).slice(0, 60).map((s, idx) => ({
      id: migStr(s.id || `stat-mig-${idx}`).slice(0, 60),
      名称: migStr(s.名称 || `统计${idx + 1}`).slice(0, 60),
      次数: Math.max(0, Math.round(Number(s.次数) || 0)),
      单位: migStr(s.单位 || '次').slice(0, 16),
      说明: migStr(s.说明 || '').slice(0, 300),
    }));
    addMap('宿主.性经验.统计项', '/宿主/性经验/统计项', cleanStats);
  }
  if (Array.isArray(sexExp.体内精液累计)) {
    addMap('宿主.性经验.体内精液累计', '/宿主/性经验/体内精液累计', sexExp.体内精液累计.filter(Boolean).slice(0, 30).map((x, idx) => ({
      id: migStr(x.id || `cum-mig-${idx}`).slice(0, 60),
      部位: migStr(x.部位 || '小穴').slice(0, 40),
      总量ml: Math.max(0, Number(x.总量ml) || 0),
      物种来源: Array.isArray(x.物种来源) ? x.物种来源.map(String).slice(0, 30) : [],
    })));
  } else if (migIsObj(sexExp.体内精液)) {
    const rows = Object.entries(sexExp.体内精液).map(([part, val], idx) => ({
      id: `cum-mig-${idx}`,
      部位: migStr(part).slice(0, 40),
      总量ml: Math.max(0, Number(val) || 0),
      物种来源: Array.isArray(sexExp.精液来源?.[part]) ? sexExp.精液来源[part].map(String).slice(0, 30) : [],
    }));
    addMap('宿主.性经验.体内精液', '/宿主/性经验/体内精液累计', rows, 'convert_cum_total');
  }
  if (Array.isArray(sexExp.关系物种)) {
    const allowedCats = new Set(['人形生物', '动物', '虫类', '触手', '魔物']);
    const cleanSpecies = sexExp.关系物种.filter((x) => x && allowedCats.has(x.类别)).slice(0, 20).map((x) => ({
      类别: x.类别,
      次数: Math.max(0, Math.round(Number(x.次数) || 0)),
      物种描述: migStr(x.物种描述 || '').slice(0, 600),
    }));
    addMap('宿主.性经验.关系物种', '/宿主/性经验/关系物种', cleanSpecies);
  }
  if (Array.isArray(sexExp.性履历)) {
    addMap('宿主.性经验.性履历', '/宿主/性经验/性履历', sexExp.性履历.filter(Boolean).slice(0, 60).map((h, idx) => ({
      id: migStr(h.id || `sh-mig-${idx}`).slice(0, 60),
      行为: migStr(h.行为 || h.项目 || '记录').slice(0, 40),
      第一次: {
        地点: migStr(h.第一次?.地点 || '').slice(0, 120),
        对象: migStr(h.第一次?.对象 || '').slice(0, 120),
        部位: migStr(h.第一次?.部位 || '').slice(0, 120),
        描述: migStr(h.第一次?.描述 || '').slice(0, 400),
      },
      最近: {
        地点: migStr(h.最近?.地点 || '').slice(0, 120),
        对象: migStr(h.最近?.对象 || '').slice(0, 120),
        部位: migStr(h.最近?.部位 || '').slice(0, 120),
        描述: migStr(h.最近?.描述 || '').slice(0, 400),
      },
    })));
  }

  // 6. 技能与称号 / 特质
  const skillsBox = migIsObj(host.技能与称号) ? host.技能与称号 : null;
  const traits = migIsObj(host.特质) ? host.特质 : null;
  if (skillsBox || traits) {
    const srcReg = skillsBox?.常规技能 || traits?.常规技能;
    if (Array.isArray(srcReg)) {
      addMap(skillsBox?.常规技能 ? '宿主.技能与称号.常规技能' : '宿主.特质.常规技能', '/宿主/技能与称号/常规技能', srcReg.filter(Boolean).slice(0, 80).map((x, i) => (
        typeof x === 'string'
          ? { id: `sk-mig-${i}`, 名称: x.slice(0, 80), 等级: 'Lv.1 掌握', 类别: '常规', 描述: '从旧档案迁移的常规技能。' }
          : { id: migStr(x.id || `sk-mig-${i}`).slice(0, 80), 名称: migStr(x.名称).slice(0, 80), 等级: migStr(x.等级 || 'Lv.1 初窥').slice(0, 40), 类别: migStr(x.类别 || '常规').slice(0, 40), 描述: migStr(x.描述 || '').slice(0, 600) }
      )));
    }
    const srcErot = skillsBox?.色情技能 || traits?.色情天赋;
    if (Array.isArray(srcErot)) {
      addMap(skillsBox?.色情技能 ? '宿主.技能与称号.色情技能' : '宿主.特质.色情天赋', '/宿主/技能与称号/色情技能', srcErot.filter(Boolean).slice(0, 80).map((x, i) => (
        typeof x === 'string'
          ? { id: `esk-mig-${i}`, 名称: x.slice(0, 80), 等级: 'Lv.1 掌握', 关联: '旧档案天赋', 描述: '从旧档案迁移的色情天赋。' }
          : { id: migStr(x.id || `esk-mig-${i}`).slice(0, 80), 名称: migStr(x.名称).slice(0, 80), 等级: migStr(x.等级 || 'Lv.1 生涩').slice(0, 40), 关联: migStr(x.关联 || '').slice(0, 80), 描述: migStr(x.描述 || '').slice(0, 600) }
      )));
    }
    const srcTitle = skillsBox?.称号成就 || traits?.称号成就;
    if (Array.isArray(srcTitle)) {
      addMap(skillsBox?.称号成就 ? '宿主.技能与称号.称号成就' : '宿主.特质.称号成就', '/宿主/技能与称号/称号成就', srcTitle.filter(Boolean).slice(0, 80).map((x, i) => (
        typeof x === 'string'
          ? { id: `tt-mig-${i}`, 名称: x.slice(0, 80), 品质: '常规', 佩戴: false, 来源: '旧成就', 效果: '从旧档案迁移。' }
          : { id: migStr(x.id || `tt-mig-${i}`).slice(0, 80), 名称: migStr(x.名称).slice(0, 80), 品质: migStr(x.品质 || '普通').slice(0, 30), 佩戴: Boolean(x.佩戴), 来源: migStr(x.来源 || '').slice(0, 200), 效果: migStr(x.效果 || '').slice(0, 600) }
      )));
    }
  }

  // 7. 系统（积分在 MVU 为 系统.积分，旧插件 v7 为 宿主.积分）
  const rawScore = sys.积分 !== undefined ? sys.积分 : host.积分;
  if (rawScore !== undefined && rawScore !== null) {
    const scoreFrom = sys.积分 !== undefined ? '系统.积分' : '宿主.积分';
    if (sys.积分 !== undefined && host.积分 !== undefined && Number(sys.积分) !== Number(host.积分)) {
      addAmbiguous(scoreFrom, '/系统/积分', { 系统积分: sys.积分, 宿主积分: host.积分 }, '两处积分数值不一致，需人工确认');
    } else {
      const p = migParseStrictNumber(rawScore);
      if (p.ok && p.value >= 0 && p.value <= 99999999) addMap(scoreFrom, '/系统/积分', Math.round(p.value));
      else addAmbiguous(scoreFrom, '/系统/积分', rawScore, p.reason || '积分超出 0–99999999');
    }
  }
  if (sys.主推主题 !== undefined) addMap('系统.主推主题', '/系统/主推主题', migStr(sys.主推主题).slice(0, 60));
  if (sys.投影模式 !== undefined) {
    const pm = migStr(sys.投影模式);
    if (['可见', '半透明', '隐藏'].includes(pm)) addMap('系统.投影模式', '/系统/投影模式', pm);
    else addAmbiguous('系统.投影模式', '/系统/投影模式', sys.投影模式, '投影模式须为 可见/半透明/隐藏');
  }

  // 8. 世界
  for (const wkey of ['日期', '时间', '地点', '环境']) {
    if (world[wkey] !== undefined && world[wkey] !== null) {
      addMap(`世界.${wkey}`, `/世界/${wkey}`, migStr(world[wkey]).slice(0, 2000));
    }
  }

  // 9. Explicit dropped transient/control blocks
  for (const dkey of ['C1', 'C2', 'C3', '商店', '记录']) {
    if (sys[dkey] !== undefined) addDropped(`系统.${dkey}`, '运行态/控制或历史展示容器，不覆盖新版 P2 状态仓库');
  }
  if (host.装备 !== undefined) addDropped('宿主.装备', 'v0.4.13 前旧版装备键，已被衣饰槽位替代');

  // 10. Collect remaining unknown top-level keys on 宿主 / 系统 / 世界 / root
  const handledHostTop = new Set(['姓名', '性别', '年龄', '身份', '等级', '积分', '体力', '精神', '外貌', '内心', '身体', '衣饰', '关系', '社交', '性癖', '性经验', '技能与称号', '特质', '装备']);
  for (const k of Object.keys(host)) {
    if (!handledHostTop.has(k)) unknown.push({ path: `宿主.${k}`, reason: '未在 P2 迁移表登记的旧字段' });
  }
  const handledSysTop = new Set(['积分', '主推主题', '投影模式', 'C1', 'C2', 'C3', '商店', '记录', '作弊模式', '接口设置', '主题线', '主题进度', '激活主题线']);
  for (const k of Object.keys(sys)) {
    if (!handledSysTop.has(k)) unknown.push({ path: `系统.${k}`, reason: '未在 P2 迁移表登记的系统字段' });
  }
  for (const k of Object.keys(source)) {
    if (!['宿主', '系统', '世界'].includes(k)) {
      unknown.push({ path: k, reason: '顶层未识别扩展键' });
    }
  }

  const ops = mapped.map((m) => ({ op: 'set', path: m.to, value: cloneJSON(m.value) }));
  return {
    ok: true,
    sourceType: detectedType,
    sourceDigest,
    alreadyImported,
    targetRevision,
    mapped,
    ops,
    ambiguous,
    unknown,
    dropped,
    summary: {
      mappedCount: mapped.length,
      changedCount: mapped.filter((x) => x.changed).length,
      ambiguousCount: ambiguous.length,
      unknownCount: unknown.length,
      droppedCount: dropped.length,
    },
  };
}

function getMigrationBackup(chatKey, backupStorage) {
  if (!backupStorage || typeof backupStorage.getItem !== 'function') return null;
  try {
    const raw = backupStorage.getItem(`${MIGRATION_BACKUP_PREFIX}${chatKey}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function commitMigrationToHQStore({
  preview,
  store,
  context,
  expectedRevision,
  backupStorage = null,
  eventId = '',
  messageVersion = null,
} = {}) {
  if (!preview?.ok || !Array.isArray(preview.ops) || !preview.ops.length) {
    return { ok: false, code: 'EMPTY_MIGRATION', message: '没有可提交的已映射字段。' };
  }
  if (!store || !context) {
    return { ok: false, code: 'INVALID_ARGS', message: '缺少 HQStore 或 HQContext。' };
  }

  if (store.status === 'ready' && expectedRevision !== store.revision) {
    return { ok: false, code: 'REVISION_CONFLICT', revision: store.revision, message: `期望修订号 ${expectedRevision} 与当前 ${store.revision} 不一致，已拒绝覆盖。` };
  }
  if (store.status !== 'empty' && store.status !== 'ready') {
    return { ok: false, code: 'STORE_NOT_READY', status: store.status, message: '请先 load() 且确保仓库未损坏。' };
  }

  const chatKey = store.identity?.chatId || 'default';
  const beforeSnap = store.getSnapshot();
  if (backupStorage && typeof backupStorage.setItem === 'function') {
    backupStorage.setItem(`${MIGRATION_BACKUP_PREFIX}${chatKey}`, JSON.stringify({
      savedAt: new Date().toISOString(),
      target: 'hq_store_v2',
      expectedRevision: store.revision,
      snapshot: beforeSnap,
      sourceDigest: preview.sourceDigest,
    }));
  }

  const token = context.capture({ action: 'p3-migration', sourceDigest: preview.sourceDigest });
  const srcMsgVer = messageVersion ?? token.messageVersion ?? null;
  const baseEvent = eventId || `mig-${preview.sourceDigest}-${expectedRevision}`;
  let curRev = store.revision;

  if (store.status === 'empty') {
    const initRes = store.initialize({
      ops: [],
      eventId: `${baseEvent}-init`,
      expectedRevision: 0,
      actor: 'user',
      source: { module: 'migration', kind: 'initialize', relatedEventId: null, messageId: 'migration', messageVersion: srcMsgVer },
      token,
    });
    if (!initRes.ok) return initRes;
    curRev = initRes.revision;
  }

  const chunks = [];
  for (let i = 0; i < preview.ops.length; i += MIG_MAX_OPS_PER_BATCH) {
    chunks.push(preview.ops.slice(i, i + MIG_MAX_OPS_PER_BATCH));
  }

  const receipts = [];
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const res = store.commit({
      ops: chunks[idx],
      eventId: `${baseEvent}-b${idx}`,
      expectedRevision: curRev,
      actor: 'user',
      source: { module: 'migration', kind: 'state-change', relatedEventId: `${baseEvent}-init`, messageId: 'migration', messageVersion: srcMsgVer },
      token,
    });
    if (!res.ok) return res;
    curRev = res.revision;
    receipts.push(res.receipt);
  }

  return {
    ok: true,
    revision: curRev,
    batches: chunks.length,
    appliedOps: preview.ops.length,
    sourceDigest: preview.sourceDigest,
    receipts,
  };
}

function commitMigrationToLegacyStore({ preview, store, backupStorage = null } = {}) {
  if (!preview?.ok || !Array.isArray(preview.ops) || !preview.ops.length) {
    return { ok: false, code: 'EMPTY_MIGRATION', message: '没有可写入的已映射字段。' };
  }
  if (!store || !store.state) return { ok: false, code: 'INVALID_STORE', message: '缺少可读写的 Store。' };

  const chatKey = store.chatId || 'default';
  const prevState = cloneJSON(store.state);
  const prevRevision = Number(store.revision) || 0;
  const prevDigest = String(store.lastMigrationDigest || '');

  if (backupStorage && typeof backupStorage.setItem === 'function') {
    backupStorage.setItem(`${MIGRATION_BACKUP_PREFIX}${chatKey}`, JSON.stringify({
      savedAt: new Date().toISOString(),
      target: 'legacy_store',
      revision: prevRevision,
      lastMigrationDigest: prevDigest,
      state: prevState,
      sourceDigest: preview.sourceDigest,
    }));
  }

  const nextState = cloneJSON(store.state);
  let applied = 0;
  for (const op of preview.ops) {
    if (migSetPath(nextState, op.path, op.value)) applied += 1;
  }
  store.state = nextState;
  store.lastMigrationDigest = preview.sourceDigest;
  const saveRes = store.save();
  if (saveRes && saveRes.ok === false) {
    store.state = prevState;
    store.lastMigrationDigest = prevDigest;
    return { ok: false, code: 'SAVE_FAILED', message: saveRes.error || '迁移写入存储失败，已自动回退。' };
  }

  return {
    ok: true,
    appliedOps: applied,
    revision: store.revision,
    sourceDigest: preview.sourceDigest,
    backupKey: `${MIGRATION_BACKUP_PREFIX}${chatKey}`,
  };
}

function rollbackLegacyMigration({ store, backupStorage = null } = {}) {
  if (!store) return { ok: false, message: '缺少 Store 实例' };
  const chatKey = store.chatId || 'default';
  const backup = getMigrationBackup(chatKey, backupStorage);
  if (!backup || !backup.state) {
    return { ok: false, message: '没有找到可回滚的迁移前备份。' };
  }
  const prevState = cloneJSON(store.state);
  store.state = cloneJSON(backup.state);
  store.lastMigrationDigest = String(backup.lastMigrationDigest || '');
  const saveRes = store.save();
  if (saveRes && saveRes.ok === false) {
    store.state = prevState;
    return { ok: false, message: saveRes.error || '回滚持久化失败。' };
  }
  return { ok: true, restoredFrom: backup.savedAt, revision: store.revision };
}

return { MIGRATION_BACKUP_PREFIX, hashMigrationSource, previewMigration, commitMigrationToHQStore, commitMigrationToLegacyStore, rollbackLegacyMigration, getMigrationBackup };
})();

// ---- lib/hq-command-deck.js ----
const { DECK_KEY_PREFIX, DECK_START_MARKER, DECK_END_MARKER, DEFAULT_DECK_BUDGET, MAX_DECK_BUDGET, composeDeckText, mergeDeckIntoTextarea, matchSentDeckEntries, CommandDeck } = (() => {
// P4: Active Command Deck (DEC-070).
// Explicit user-controlled queue separating completed receipts, action intents, and essential facts.
// Per-chat storage isolation; never auto-sends; never truncates silently; matches actual sent text.

const DECK_KEY_PREFIX = 'hq_command_deck_v1:';
const DECK_START_MARKER = '【指令舱同步】';
const DECK_END_MARKER = '【/指令舱同步】';
const DEFAULT_DECK_BUDGET = 2400;
const MAX_DECK_BUDGET = 6000;

const cdClone = (v) => JSON.parse(JSON.stringify(v));
const cdStr = (v) => (v == null ? '' : String(v).trim());

function cdEscapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cdEntryLine(entry) {
  const tag = entry.type === 'receipt'
    ? '[已完成回执]'
    : (entry.type === 'intent' ? '[行动意图]' : '[必要事实]');
  const body = cdStr(entry.text).replace(/\r\n/g, '\n');
  if (!body) return '';
  if (body.startsWith(tag)) return body;
  return `${tag} ${body}`;
}

function composeDeckText(entries = [], { maxChars = DEFAULT_DECK_BUDGET } = {}) {
  const safeMax = Math.max(400, Math.min(MAX_DECK_BUDGET, Number(maxChars) || DEFAULT_DECK_BUDGET));
  const selected = (Array.isArray(entries) ? entries : []).filter(
    (e) => e && e.selected !== false && e.status !== 'sent' && cdStr(e.text) !== '',
  );
  if (!selected.length) {
    return { text: '', chars: 0, maxChars: safeMax, overBudget: false, selectedCount: 0, lines: [] };
  }
  const lines = selected.map(cdEntryLine).filter(Boolean);
  const block = [
    DECK_START_MARKER,
    ...lines.map((line, i) => `${i + 1}. ${line}`),
    '（以上为玩家主动附加的交易回执、行动意图与设定事实；请结合玩家正文叙事，不要重复扣款或未判定先发放奖励。）',
    DECK_END_MARKER,
  ].join('\n');
  return {
    text: block,
    chars: block.length,
    maxChars: safeMax,
    overBudget: block.length > safeMax,
    selectedCount: lines.length,
    lines,
  };
}

function mergeDeckIntoTextarea(existingText, deckBlock) {
  const base = String(existingText ?? '');
  const cleanDeck = String(deckBlock ?? '').trim();
  const blockRe = new RegExp(
    `\\n*${cdEscapeRegex(DECK_START_MARKER)}[\\s\\S]*?${cdEscapeRegex(DECK_END_MARKER)}\\n*`,
    'g',
  );
  const withoutOld = base.replace(blockRe, (match, offset) => {
    const before = base.slice(0, offset);
    const after = base.slice(offset + match.length);
    return before && after ? '\n\n' : '';
  }).trimEnd();

  if (!cleanDeck) return withoutOld;
  if (!withoutOld.trim()) return cleanDeck;
  return `${withoutOld}\n\n${cleanDeck}`;
}

function matchSentDeckEntries(entries = [], sentMessageText = '') {
  const sent = String(sentMessageText ?? '');
  const matchedIds = [];
  const unmatchedStagedIds = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !['staged', 'awaiting_confirm'].includes(entry.status)) continue;
    const probe = cdStr(entry.stagedText || entry.text);
    const coreLine = cdEntryLine(entry);
    const hit = Boolean(probe && (sent.includes(probe) || (coreLine && sent.includes(coreLine))));
    if (hit) matchedIds.push(entry.id);
    else unmatchedStagedIds.push(entry.id);
  }
  return { matchedIds, unmatchedStagedIds };
}

class CommandDeck {
  constructor(chatKey = 'default', storage = null) {
    this.chatKey = cdStr(chatKey) || 'default';
    this.storage = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
    this.entries = [];
    this.maxChars = DEFAULT_DECK_BUDGET;
    this.lastStorageError = '';
    this.load();
  }

  storageKey() {
    return `${DECK_KEY_PREFIX}${this.chatKey}`;
  }

  load() {
    this.lastStorageError = '';
    if (!this.storage || typeof this.storage.getItem !== 'function') {
      this.entries = [];
      return this.entries;
    }
    try {
      const raw = this.storage.getItem(this.storageKey());
      if (!raw) {
        this.entries = [];
        return this.entries;
      }
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.maxChars = Math.max(400, Math.min(MAX_DECK_BUDGET, Number(parsed.maxChars) || DEFAULT_DECK_BUDGET));
        this.entries = Array.isArray(parsed.entries) ? parsed.entries.filter((e) => e && e.id) : [];
      } else {
        this.entries = [];
      }
    } catch (error) {
      this.entries = [];
      this.lastStorageError = String(error?.message || error);
    }
    return this.entries;
  }

  persist() {
    if (!this.storage || typeof this.storage.setItem !== 'function') return true;
    try {
      this.storage.setItem(this.storageKey(), JSON.stringify({
        chatKey: this.chatKey,
        maxChars: this.maxChars,
        entries: this.entries,
      }));
      this.lastStorageError = '';
      return true;
    } catch (error) {
      this.lastStorageError = String(error?.message || error);
      return false;
    }
  }

  switchChat(nextChatKey) {
    this.chatKey = cdStr(nextChatKey) || 'default';
    return this.load();
  }

  setBudget(maxChars) {
    this.maxChars = Math.max(400, Math.min(MAX_DECK_BUDGET, Math.round(Number(maxChars) || DEFAULT_DECK_BUDGET)));
    this.persist();
    return this.maxChars;
  }

  enqueueReceipt({ module = 'shop', title = '操作回执', text = '', linkedEventId = '', immutableMeta = null } = {}) {
    const cleanText = cdStr(text);
    const eventId = cdStr(linkedEventId);
    if (!cleanText) return { added: false, reason: 'EMPTY_TEXT' };
    if (eventId) {
      const existing = this.entries.find((e) => e.linkedEventId === eventId);
      if (existing) return { added: false, duplicate: true, entry: cdClone(existing) };
    }
    const now = new Date().toISOString();
    const entry = {
      id: `dk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      chatKey: this.chatKey,
      type: 'receipt',
      module: cdStr(module) || 'shop',
      title: cdStr(title) || '已完成回执',
      text: cleanText,
      stagedText: '',
      linkedEventId: eventId,
      immutableMeta: immutableMeta ? cdClone(immutableMeta) : null,
      status: 'draft',
      selected: true,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.push(entry);
    this.persist();
    return { added: true, duplicate: false, entry: cdClone(entry) };
  }

  enqueueIntent({ module = 'user', title = '行动意图', text = '' } = {}) {
    const cleanText = cdStr(text);
    if (!cleanText) return { added: false, reason: 'EMPTY_TEXT' };
    const now = new Date().toISOString();
    const entry = {
      id: `dk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      chatKey: this.chatKey,
      type: 'intent',
      module: cdStr(module) || 'user',
      title: cdStr(title) || '行动意图',
      text: cleanText,
      stagedText: '',
      linkedEventId: '',
      immutableMeta: null,
      status: 'draft',
      selected: true,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.push(entry);
    this.persist();
    return { added: true, duplicate: false, entry: cdClone(entry) };
  }

  enqueueFact({ module = 'social', title = '设定事实', text = '', dedupeKey = '' } = {}) {
    const cleanText = cdStr(text);
    if (!cleanText) return { added: false, reason: 'EMPTY_TEXT' };
    const dKey = cdStr(dedupeKey);
    const now = new Date().toISOString();
    if (dKey) {
      const existingDraft = this.entries.find(
        (e) => e.type === 'fact' && e.status === 'draft' && e.immutableMeta?.dedupeKey === dKey,
      );
      if (existingDraft) {
        existingDraft.text = cleanText;
        existingDraft.title = cdStr(title) || existingDraft.title;
        existingDraft.selected = true;
        existingDraft.updatedAt = now;
        this.persist();
        return { added: false, updated: true, entry: cdClone(existingDraft) };
      }
    }
    const entry = {
      id: `dk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      chatKey: this.chatKey,
      type: 'fact',
      module: cdStr(module) || 'social',
      title: cdStr(title) || '设定事实',
      text: cleanText,
      stagedText: '',
      linkedEventId: '',
      immutableMeta: dKey ? { dedupeKey: dKey } : null,
      status: 'draft',
      selected: true,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.push(entry);
    this.persist();
    return { added: true, duplicate: false, entry: cdClone(entry) };
  }

  toggleSelect(id) {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry || entry.status === 'sent') return false;
    entry.selected = !entry.selected;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return true;
  }

  move(id, delta) {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    const nextIdx = idx + (delta < 0 ? -1 : 1);
    if (nextIdx < 0 || nextIdx >= this.entries.length) return false;
    const [item] = this.entries.splice(idx, 1);
    this.entries.splice(nextIdx, 0, item);
    this.persist();
    return true;
  }

  updateText(id, nextText) {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry || entry.status === 'sent') return false;
    // Editing text updates display copy only; immutableMeta (source accounting) never changes.
    entry.text = cdStr(nextText);
    if (entry.status === 'staged' || entry.status === 'unknown') entry.status = 'draft';
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return true;
  }

  remove(id) {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    // Removing a receipt from deck never refunds credits or mutates store.
    this.entries.splice(idx, 1);
    this.persist();
    return true;
  }

  preview({ maxChars } = {}) {
    return composeDeckText(this.entries, { maxChars: maxChars ?? this.maxChars });
  }

  stageToTextarea(existingText = '', { maxChars } = {}) {
    const p = this.preview({ maxChars });
    if (!p.selectedCount) return { ok: false, reason: 'EMPTY_SELECTION', message: '请至少勾选一条待发送条目。', ...p };
    if (p.overBudget) {
      return {
        ok: false,
        reason: 'OVER_BUDGET',
        message: `所选内容共 ${p.chars} 字，超出上限 ${p.maxChars} 字；请取消勾选或精简文字，指令舱不会静默截断。`,
        ...p,
      };
    }
    const now = new Date().toISOString();
    for (const entry of this.entries) {
      if (entry.selected !== false && entry.status !== 'sent' && cdStr(entry.text)) {
        entry.status = 'staged';
        entry.stagedText = cdStr(entry.text);
        entry.updatedAt = now;
      }
    }
    this.persist();
    return {
      ok: true,
      mergedText: mergeDeckIntoTextarea(existingText, p.text),
      ...p,
    };
  }

  confirmSent(sentMessageText) {
    const { matchedIds, unmatchedStagedIds } = matchSentDeckEntries(this.entries, sentMessageText);
    const matchedSet = new Set(matchedIds);
    const unmatchedSet = new Set(unmatchedStagedIds);
    const now = new Date().toISOString();
    for (const entry of this.entries) {
      if (matchedSet.has(entry.id)) {
        entry.status = 'sent';
        entry.selected = false;
        entry.updatedAt = now;
      } else if (unmatchedSet.has(entry.id)) {
        // User edited out or omitted before sending: revert only those unmatched staged entries to draft.
        entry.status = 'draft';
        entry.stagedText = '';
        entry.updatedAt = now;
      }
    }
    this.persist();
    return { matchedCount: matchedIds.length, revertedCount: unmatchedStagedIds.length, matchedIds, unmatchedStagedIds };
  }

  markUnknown() {
    const now = new Date().toISOString();
    let count = 0;
    for (const entry of this.entries) {
      if (entry.status === 'staged' || entry.status === 'awaiting_confirm') {
        entry.status = 'unknown';
        entry.updatedAt = now;
        count += 1;
      }
    }
    this.persist();
    return count;
  }

  markFailed() {
    const now = new Date().toISOString();
    let count = 0;
    for (const entry of this.entries) {
      if (entry.status === 'staged' || entry.status === 'awaiting_confirm') {
        entry.status = 'failed';
        entry.updatedAt = now;
        count += 1;
      }
    }
    this.persist();
    return count;
  }

  clearSent() {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.status !== 'sent');
    this.persist();
    return before - this.entries.length;
  }

  activeCount() {
    return this.entries.filter((e) => e.status !== 'sent').length;
  }
}

return { DECK_KEY_PREFIX, DECK_START_MARKER, DECK_END_MARKER, DEFAULT_DECK_BUDGET, MAX_DECK_BUDGET, composeDeckText, mergeDeckIntoTextarea, matchSentDeckEntries, CommandDeck };
})();

// ---- lib/hq-llm-router.js ----
const { normalizeOpenAIChatUrl, resolveApiRoute, callRoutedLLM, testApiRoute } = (() => {
// P4: Multi-mode API & Preset Router for Variable (C1/Sync) vs Generation (Shop/Long-desc).
// Supports: follow_main (SillyTavern host), shared_custom (single OpenAI-compatible endpoint),
// and separate (distinct variable API & generation API).

const rtStr = (v) => (v == null ? '' : String(v).trim());

function normalizeOpenAIChatUrl(rawUrl) {
  const s = rtStr(rawUrl).replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+/i.test(s)) return '';
  if (/\/chat\/completions$/i.test(s)) return s;
  return `${s}/chat/completions`;
}

function resolveApiRoute(apiSettings = {}, taskKind = 'variable') {
  const cfg = apiSettings && typeof apiSettings === 'object' ? apiSettings : {};
  const mode = ['follow_main', 'shared_custom', 'separate'].includes(cfg.模式) ? cfg.模式 : 'follow_main';
  const varApi = cfg.变量API && typeof cfg.变量API === 'object' ? cfg.变量API : {};
  const genApi = cfg.生成API && typeof cfg.生成API === 'object' ? cfg.生成API : {};

  if (mode === 'follow_main') {
    const chosenPreset = taskKind === 'generation' ? genApi : varApi;
    return {
      mode,
      taskKind,
      transport: 'host',
      url: '',
      model: 'host-main',
      key: '',
      presetMode: chosenPreset.presetMode === 'custom' ? 'custom' : 'follow_main',
      presetName: rtStr(chosenPreset.presetName),
    };
  }

  const chosen = (mode === 'separate' && taskKind === 'generation') ? genApi : varApi;
  return {
    mode,
    taskKind,
    transport: 'openai-compatible',
    url: rtStr(chosen.url),
    model: rtStr(chosen.model),
    key: rtStr(chosen.key),
    presetMode: chosen.presetMode === 'custom' ? 'custom' : 'follow_main',
    presetName: rtStr(chosen.presetName),
  };
}

function rtAbortError(message = '请求已取消（切换聊天或手动停止）') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

async function callRoutedLLM({
  host,
  apiSettings,
  taskKind = 'variable',
  prompt,
  systemPrompt = '',
  responseLength = 1600,
  timeout = 90000,
  signal = null,
  fetchImpl = null,
} = {}) {
  if (signal?.aborted) throw rtAbortError();
  const route = resolveApiRoute(apiSettings, taskKind);
  const started = Date.now();
  const presetHeader = route.presetMode === 'custom' && route.presetName
    ? `[预设标签：${route.presetName}]\n`
    : '';
  const finalSystemPrompt = `${presetHeader}${rtStr(systemPrompt)}`.trim();
  const promptText = String(prompt ?? '');
  const promptChars = promptText.length + finalSystemPrompt.length;

  if (route.transport === 'host') {
    if (!host || typeof host.generate !== 'function') {
      throw new Error('缺少 SillyTavern Host 生成接口');
    }
    let abortReject = null;
    const abortPromise = new Promise((_, reject) => {
      abortReject = reject;
    });
    const onAbort = () => abortReject?.(rtAbortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const text = await Promise.race([
        host.generate({
          prompt: promptText,
          systemPrompt: finalSystemPrompt,
          responseLength,
          timeout,
        }),
        abortPromise,
      ]);
      const finalText = String(text ?? '');
      return {
        text: finalText,
        telemetry: {
          transport: 'host',
          mode: route.mode,
          taskKind,
          model: 'host-main',
          presetName: route.presetName,
          promptChars,
          responseChars: finalText.length,
          durationMs: Date.now() - started,
        },
      };
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  // OpenAI-compatible HTTP endpoint
  const endpoint = normalizeOpenAIChatUrl(route.url);
  if (!endpoint) {
    throw new Error(`自定义 ${taskKind === 'generation' ? '生成' : '变量'} API Endpoint 无效，请在【设置】填写以 http:// 或 https:// 开头的地址`);
  }
  if (!route.model) {
    throw new Error(`自定义 ${taskKind === 'generation' ? '生成' : '变量'} API 尚未填写 Model 名称`);
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前环境不支持 fetch 请求');
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeout) || 90000));

  try {
    const messages = [];
    if (finalSystemPrompt) messages.push({ role: 'system', content: finalSystemPrompt });
    messages.push({ role: 'user', content: promptText });

    const headers = { 'Content-Type': 'application/json' };
    if (route.key) headers.Authorization = `Bearer ${route.key}`;

    const res = await doFetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: route.model,
        messages,
        max_tokens: Math.min(8192, Math.max(128, Math.round(Number(responseLength) || 1600))),
      }),
    });

    if (!res || !res.ok) {
      let errSnippet = '';
      try { errSnippet = (await res.text()).slice(0, 180); } catch {}
      throw new Error(`自定义 API 返回异常 HTTP ${res?.status ?? '?'}${errSnippet ? `：${errSnippet}` : ''}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('自定义 API 未返回有效文本 choices[0].message.content');
    }

    return {
      text: content,
      telemetry: {
        transport: 'openai-compatible',
        mode: route.mode,
        taskKind,
        model: route.model,
        presetName: route.presetName,
        promptChars,
        responseChars: content.length,
        durationMs: Date.now() - started,
      },
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw signal?.aborted ? rtAbortError() : new Error(`自定义 API 请求超时（>${Math.round((timeout || 90000) / 1000)}s）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

async function testApiRoute({ host, apiSettings, taskKind = 'variable', fetchImpl = null } = {}) {
  const route = resolveApiRoute(apiSettings, taskKind);
  if (route.transport === 'host') {
    const ctx = host?.context?.() || {};
    const ok = typeof ctx.generateRaw === 'function' || typeof ctx.generateQuietPrompt === 'function';
    return {
      ok,
      route,
      latencyMs: 0,
      message: ok
        ? `当前跟随酒馆主 API（已检测到 ${typeof ctx.generateRaw === 'function' ? 'generateRaw' : 'generateQuietPrompt'}）`
        : '当前为离线/无酒馆宿主环境，未检测到 generateRaw 或 generateQuietPrompt',
    };
  }
  try {
    const res = await callRoutedLLM({
      host,
      apiSettings,
      taskKind,
      prompt: 'Connection check. Reply with OK only.',
      systemPrompt: 'Health check probe.',
      responseLength: 64,
      timeout: 15000,
      fetchImpl,
    });
    return {
      ok: true,
      route,
      latencyMs: res.telemetry.durationMs,
      replyPreview: res.text.trim().slice(0, 60),
      message: `连接成功 · ${res.telemetry.model} · ${res.telemetry.durationMs}ms`,
    };
  } catch (error) {
    return {
      ok: false,
      route,
      latencyMs: 0,
      message: String(error?.message || error),
    };
  }
}

return { normalizeOpenAIChatUrl, resolveApiRoute, callRoutedLLM, testApiRoute };
})();

// ---- lib/host.js ----
const { Host } = (() => {
// 宿主桥：只在这里碰 SillyTavern 的上下文与事件。
class Host {
  constructor() {
    this.ctx = null;
    this.disposers = [];
  }

  async ready(timeout = 30000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
        this.ctx = SillyTavern.getContext();
        return this;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('SillyTavern 上下文未就绪');
  }

  context() {
    try {
      if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
        this.ctx = SillyTavern.getContext();
      }
    } catch {}
    return this.ctx || {};
  }

  on(name, handler) {
    const ctx = this.context();
    const es = ctx.eventSource;
    if (!es || typeof es.on !== 'function') return () => {};
    const mapped = (ctx.eventTypes && ctx.eventTypes[name]) || name;
    es.on(mapped, handler);
    const off = () => {
      try {
        if (typeof es.removeListener === 'function') es.removeListener(mapped, handler);
        else if (typeof es.off === 'function') es.off(mapped, handler);
      } catch {}
    };
    this.disposers.push(off);
    return off;
  }

  clearListeners() {
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch {}
    }
  }

  chatId() {
    const ctx = this.context();
    return String(ctx.chatId || ctx.getCurrentChatId?.() || 'default');
  }

  messages() {
    const ctx = this.context();
    return Array.isArray(ctx.chat) ? ctx.chat : [];
  }

  characterName() {
    const ctx = this.context();
    const ch = ctx.characters?.[ctx.characterId];
    return ch?.name || ctx.name2 || '角色';
  }

  userName() {
    const ctx = this.context();
    return ctx.name1 || '你';
  }

  identity() {
    const ctx = this.context();
    const ch = ctx.characters?.[ctx.characterId];
    const userId = String(ctx.userId || ctx.name1 || 'local-user');
    const cardId = String(ctx.characterId ?? ch?.avatar ?? ch?.name ?? 'card-default');
    const chatId = this.chatId();
    const branchId = String(ctx.mainChat || ctx.branchId || 'main');
    return { userId, cardId, chatId, branchId };
  }

  cardProfile() {
    const ctx = this.context();
    const ch = ctx.characters?.[ctx.characterId];
    const data = ch?.data || ch || {};
    const ext = data.extensions || {};
    const cp = ext.hq_card_profile;
    if (cp && typeof cp === 'object' && cp.mode === 'plugin_managed') {
      return {
        mode: 'plugin_managed',
        label: '纯插件接管卡（零 MVU / 零占位符）',
        version: String(data.character_version || ''),
        profileId: String(cp.profileId || 'black-queen-p2'),
        cardName: String(cp.cardName || data.name || '临湾漫游指南'),
        systemName: String(cp.systemName || '沙盒终端'),
        legacyMvuDisabled: cp.legacyMvuDisabled !== false,
      };
    }
    const scripts = Array.isArray(ext.tavern_helper?.scripts) ? ext.tavern_helper.scripts : [];
    const hasMvu = Boolean(
      ext.mvu_worldbook_name
      || scripts.some((s) => /registerMvuSchema|mvu_loader|bundle\.js/i.test(`${s?.id || ''} ${s?.name || ''} ${s?.content || ''}`)),
    );
    if (hasMvu) {
      return {
        mode: 'legacy_mvu',
        label: '旧 MVU 兼容卡（可下方一键迁移旧档）',
        version: String(data.character_version || ''),
        profileId: 'legacy-mvu',
        cardName: String(data.name || '临湾漫游指南（旧版）'),
        systemName: '沙盒终端',
        legacyMvuDisabled: false,
      };
    }
    return {
      mode: 'generic',
      label: '通用 / 未标定角色卡（插件独立辅助）',
      version: String(data.character_version || ''),
      profileId: 'generic',
      cardName: String(data.name || '临湾漫游指南'),
      systemName: '沙盒终端',
      legacyMvuDisabled: true,
    };
  }

  messageVersion() {
    const msgs = this.messages().filter((m) => m && !m.is_system);
    if (!msgs.length) return `empty:${msgs.length}`;
    const last = msgs[msgs.length - 1];
    const id = last.mesId ?? last.id ?? last.message_id ?? msgs.length - 1;
    const text = String(last.mes || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `m:${id}:s:${msgs.length}:h:${(hash >>> 0).toString(16)}`;
  }

  getTextarea() {
    const el = document.querySelector('#send_textarea');
    return el ? String(el.value || '') : '';
  }

  isGenerating() {
    const ctx = this.context();
    return Boolean(ctx.is_generating || ctx.generating);
  }

  setPrompt(key, text, opts = {}) {
    const ctx = this.context();
    if (typeof ctx.setExtensionPrompt !== 'function') return false;
    try {
      ctx.setExtensionPrompt(
        key,
        String(text || ''),
        opts.position ?? 1,
        opts.depth ?? 1,
        opts.scan ?? false,
        opts.role ?? 0,
        opts.filter ?? null,
      );
      return true;
    } catch {
      return false;
    }
  }

  clearPrompt(key) {
    const ctx = this.context();
    try {
      if (ctx.extensionPrompts && key in ctx.extensionPrompts) delete ctx.extensionPrompts[key];
    } catch {}
    return this.setPrompt(key, '');
  }

  async generate({ prompt, systemPrompt = '', responseLength = 1800, timeout = 90000 }) {
    const ctx = this.context();
    if (!ctx) throw new Error('没有 SillyTavern 上下文');
    const run = async () => {
      if (typeof ctx.generateRaw === 'function') {
        return ctx.generateRaw({
          prompt,
          systemPrompt,
          quietToLoud: false,
          responseLength,
        });
      }
      if (typeof ctx.generateQuietPrompt === 'function') {
        return ctx.generateQuietPrompt({
          quietPrompt: prompt,
          quietToLoud: false,
          skipWIAN: false,
          responseLength,
        });
      }
      throw new Error('当前酒馆没有 generateRaw / generateQuietPrompt');
    };
    let timer = 0;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('sidecar 超时')), timeout);
    });
    try {
      return await Promise.race([run(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  mvuObject() {
    const candidates = [];
    try { if (typeof Mvu !== 'undefined') candidates.push(Mvu); } catch {}
    try { if (globalThis.Mvu) candidates.push(globalThis.Mvu); } catch {}
    try { if (window.Mvu) candidates.push(window.Mvu); } catch {}
    try { if (window.parent && window.parent !== window && window.parent.Mvu) candidates.push(window.parent.Mvu); } catch {}
    const ctx = this.context();
    if (ctx.Mvu) candidates.push(ctx.Mvu);
    return candidates.find((item) => item && typeof item.getMvuData === 'function') || null;
  }

  async waitMvu(timeout = 8000) {
    const started = Date.now();
    if (typeof globalThis.waitGlobalInitialized === 'function') {
      try {
        await Promise.race([
          globalThis.waitGlobalInitialized('Mvu'),
          new Promise((resolve) => setTimeout(resolve, timeout)),
        ]);
      } catch {}
    }
    while (Date.now() - started < timeout) {
      const mvu = this.mvuObject();
      if (mvu) return mvu;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    throw new Error('没有找到 Mvu；请确认酒馆已加载 MVU / Tavern Helper');
  }

  async getCardMvu(messageId = 'latest') {
    const mvu = await this.waitMvu();
    let data = null;
    try {
      data = await mvu.getMvuData({ type: 'message', message_id: messageId });
    } catch (error) {
      // 旧版 MVU 只提供 getVariables；仍允许只读镜像，但不允许写卡。
      const ctx = this.context();
      if (typeof ctx.getVariables !== 'function') throw error;
      data = await ctx.getVariables({ type: 'message' });
    }
    if (!data) throw new Error('MVU 返回为空；当前楼层可能还没有变量');
    const envelope = data?.stat_data && typeof data.stat_data === 'object' ? data : { stat_data: data };
    return {
      data: envelope,
      stat: envelope.stat_data,
      writable: Boolean(data?.stat_data && typeof data.stat_data === 'object'),
      hasMvu: true,
    };
  }

  async replaceCardMvu(data) {
    const mvu = await this.waitMvu();
    if (!data || typeof data.stat_data !== 'object') throw new Error('C2 需要完整 MvuData 才能安全写回');
    if (typeof mvu.replaceMvuData !== 'function') throw new Error('当前 Mvu 没有 replaceMvuData，不能写卡');
    await mvu.replaceMvuData(data, { type: 'message', message_id: 'latest' });
    return true;
  }

  setTextarea(text) {
    const el = document.querySelector('#send_textarea');
    if (!el) return false;
    el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    return true;
  }
}

return { Host };
})();

// ---- lib/demo.js ----
const { DEMO_STATE } = (() => {
const DEMO_STATE = {
  version: 2,
  宿主: {
    姓名: '林晚',
    性别: '女',
    年龄: 27,
    种族: '人类',
    体质细节: '女性（敏感带已被初步唤醒，贴身摩擦易失神）',
    身份: '广告公司文案',
    职业状态: {
      表侧职业: '广告公司文案',
      里侧职业: '临湾黑桃 Q（暗面）',
      当前锚点状态: '日常',
      职业阶段: '日常潜伏期',
    },
    等级: 3,
    积分: 1280,
    体力: 60,
    魔力: 0,
    精神: 45,
    战力: {
      基础强度: 65,
      爆发充能: 20,
      战斗姿态: '非战斗',
    },
    外貌: '黑色长发，眼下有一颗小痣；今天把头发低低束在脑后。',
    内心: '她告诉自己这只是任务，但每次系统响起提示音，心跳都会快半拍。',
    性格: {
      善恶值: 46,
      善恶描述: '不是坏人，但对「被允许的坏事」越来越缺乏抵抗力；会替别人找理由，也会替自己找借口。',
      淫乱度: 58,
      淫乱描述: '身体比嘴上诚实；被看着的时候会紧张，紧张又会让她更湿。',
      堕落度: 41,
      堕落描述: '还保留了羞耻心，所以每次退让都显得格外明显；真正让她兴奋的是「自己主动跨过去」的那一刻。',
      综合描述: '一个正在把「被强迫」改写成「想要」的人；她需要被推一把，也需要有人替她把责任拿走。',
    },
    身体: {
      身体数据: {
        身高: '168',
        体重: '52.4',
        罩杯: 'E',
        体型: '匀称偏瘦，腰细，臀线明显',
        胸围: '90',
        腰围: '61',
        臀围: '89',
        腹围: '76',
        性器官: '女性',
        腹部: '下腹微隆，能感觉到内容物的重量',
        描述: '久坐办公室的体态，肩颈有点紧；腰侧两枚黑桃烙印，触碰时会发热。',
        基础: {
          身高: 168,
          体重: 51.2,
          罩杯: 'D',
          胸围: 86,
          腰围: 61,
          臀围: 89,
          腹围: 72,
        },
        修正: {
          体重: 0.8,
          罩杯: 1,
          胸围: 4,
          腰围: 0,
          臀围: 0,
          腹围: 0,
          内容物重量: 0.4,
          内容物腹围: 4,
        },
        变化来源: [
          { 时间: '11-06', 部位: '乳房', 类型: '永久', 变化: '罩杯 D→E；胸围 +4 cm；体重 +0.8 kg', 原因: '虫姦后的乳腺改造' },
          { 时间: '11-10', 部位: '子宫', 类型: '临时', 变化: '内容物 +420 ml；体重 +0.4 kg；腹围 +4 cm', 原因: '虫精与虫卵积存' },
        ],
      },
      敏感度: 62,
      身体变化: '乳腺受异种改造使罩杯 D→E（胸围 +4 cm、体重 +0.8 kg）；子宫腔室积存虫精与虫卵约 420 ml（腹围 +4 cm）。',
      概览: {
        表情: '表面镇定，耳尖发红。',
        头部: '黑色长发，眼下有一颗小痣。',
        躯干: '匀称偏瘦，腰侧有黑桃烙印。',
        左手: '黑桃纹身。',
        右手: '未记录。',
        下体: '湿软，收缩得厉害。',
        左腿: '未记录。',
        右腿: '未记录。',
      },
      部位: {
        口穴: {
          开发度: 58,
          描述: '口腔浅处还带着拘谨，舌面被教过怎么压住齿列；深喉时会主动放松喉口，吞咽反射被磨得迟钝，精液的味道一靠近就分泌唾液。',
          标签: ['口交', '深喉', '吞精', '舌面敏感'],
        },
        小穴: {
          开发度: 72,
          描述: '湿得很快，入口会先缩一下再慢慢含住；被填满后会不自觉地夹紧，抽出去时留不住水。',
          标签: ['湿润', '收缩', '已开发'],
        },
        阴唇: {
          闭合度: 38,
          厚度: '薄',
          褶皱: '细',
          颜色: '浅',
          对称: '对称',
          描述: '颜色浅，褶皱细；被长时间撑开后会微微外翻，走路时能感觉到布料蹭过。',
          标签: ['外翻', '敏感'],
        },
        阴蒂: {
          开发度: 64,
          描述: '比从前更常充血，隔着内裤碰一下就会立起来；高潮后仍然敏感，碰第二次会发抖。',
          标签: ['充血', '敏感'],
        },
        尿道: {
          开发度: 22,
          描述: '只在被刻意照顾时才有感觉；异物感明显，但还谈不上习惯。',
          标签: ['未开发', '异物感'],
        },
        乳头: {
          开发度: 55,
          描述: '颜色偏浅，乳尖容易硬；被含住时会连带小腹发紧，泌乳尚未开始。',
          标签: ['敏感', '易硬'],
        },
        菊穴: {
          开发度: 49,
          描述: '入口紧，扩张后恢复得慢；被填满时会有明显的胀，拔出来之后还留着被撑开的错觉。',
          标签: ['紧', '慢恢复'],
        },
      },
      子宫: {
        阶段: '虫卵期',
        开发度: 42,
        容量: 500,
        当前内容量: 420,
        内容物重量: 0.4,
        图形: { 液体色: '#c97a95' },
        图层: [
          { 名称: '粘附卵', 数量: '大量', 说明: '内壁', 类型: 'dot' },
          { 名称: '圆形卵', 数量: '12 枚', 说明: '8 mm', 类型: 'dot' },
          { 名称: '蛋型卵', 数量: '4 枚', 说明: '14 mm', 类型: 'oval' },
          { 名称: '虫精', 数量: '120 ml', 说明: '未排出', 类型: 'larva' },
        ],
        内容物: [
          { 名称: '虫卵', 数量: '大量', 体积: '约 300 ml', 状态: '附着内壁；部分已孵化', 来源: '虫姦' },
          { 名称: '虫精', 数量: '积存', 体积: '约 120 ml', 状态: '腔室内未排出', 来源: '虫姦' },
        ],
        液体: [
          { 名称: '虫精', 容量: '120 ml', 颜色: '半透明乳白', 气味: '腥甜', 描述: '比人类精液更黏，贴着内壁不易流出来。' },
          { 名称: '黏液', 容量: '少量', 颜色: '透明', 气味: '淡', 描述: '受刺激后分泌，拉丝很长。' },
        ],
        怀孕: {
          状态: '未孕',
          孕周: 0,
          胎数: 0,
          胎动: '无',
          备注: '当前内容物是虫卵与虫精，不按人类妊娠计算。',
        },
        卵巢: {
          状态: '改造中',
          描述: '被虫精反复浸泡后，排卵节律变乱；对虫族精液的接受度明显上升。',
        },
        子宫口: {
          状态: '软化',
          开合: '频繁开合',
          描述: '多次虫姦后边缘变软，能主动蠕动开合，配合虫族生殖器的插入。',
        },
        内壁: {
          状态: '增厚',
          附着: '虫卵与黏液层',
          描述: '内壁附着大量虫卵，褶皱间积着虫精；长时间浸泡后生成一层黏滑的膜。',
        },
        描述: '内壁上附着着大量虫卵，子宫腔室里积着未排出的虫精；卵巢受到持续刺激，正在朝只接受虫精的方向改造；子宫口因为多次虫姦已经软化，边缘会不自觉地开合。',
      },
      体液: {
        奶水: { 当前: 0, 上限: 80, 单位: 'ml', 描述: '尚未泌乳；乳头被长时间刺激后会有胀感。' },
        膀胱: { 当前: 40, 上限: 500, 单位: 'ml', 描述: '有轻微尿意，还能忍。' },
        肠道: { 当前: 0, 上限: 2000, 单位: 'ml', 描述: '刚清理过，还有一点润滑剂的滑腻感。' },
      },
      毛发: {
        阴毛: { 长度: 4, 单位: 'cm', 状态: '修剪中', 描述: '修剪成窄窄一条，边缘整齐。' },
        腋毛: { 长度: 0, 单位: 'cm', 状态: '已除', 描述: '干净，没有毛茬。' },
        肛毛: { 长度: 0, 单位: 'cm', 状态: '已除', 描述: '清理得很彻底。' },
      },
      异常状态: [
        { 名称: '轻微发情', 描述: '体温偏高，注意力容易散；闻到特定气味时会走神。', 持续: '约 2 小时', 来源: '虫精残留' },
        { 名称: '烙印发热', 描述: '腰侧黑桃烙印间歇发热，布料摩擦会放大感觉。', 持续: '间歇', 来源: '系统改造' },
      ],
      纹身: [
        { 部位: '腰侧', 图案: '黑桃', 描述: '两枚对称的小黑桃，边缘细，发热时颜色会变深。', 状态: '永久' },
      ],
      烙印: [
        { 部位: '小腹', 图案: 'QOS 编号', 描述: '很浅的编号，只有在特定光线下才看得清。', 状态: '永久' },
      ],
      改造: [
        { 类型: '内腔', 部位: '子宫', 名称: '异种适配', 描述: '内壁褶皱增多，恢复速度变慢；对粗大异种的耐受提高。', 状态: '生效中' },
        { 类型: '皮肤', 部位: '小腹与腿根', 名称: '黏液膜', 描述: '出汗时带一点甜腥，衣物摩擦会留下淡红痕。', 状态: '生效中' },
      ],
      催眠: [
        {
          id: 'hyp-demo-1',
          层级: '低阶',
          类型: '常识微调暗示',
          媒介: '系统提示音与银色怀表节拍',
          词条名: '提示音松懈暗示',
          激发口令: '深呼吸，听三声节拍',
          强度: 35,
          内容: '听到系统提示音或怀表滴答声时肩膀先放松、双腿微微敞开两指。',
          持续: '常驻（48小时复核）',
          解除条件: '冷水洗脸后清晰复述自己真实姓名三次',
          描述: '非强控指令，更像潜意识被反复踩亮的条件开关。',
        },
      ],
    },
    衣饰: {
      服装: {
        发型: '黑色长发，低马尾',
        胸罩: '黑色蕾丝，薄杯',
        上衣: '白衬衫，第三颗扣子解开',
        内裤: '黑色蕾丝，半透',
        下装: '黑色包臀裙',
        袜子: '黑色 20D 丝袜',
        鞋子: '黑色高跟鞋 7cm',
      },
      饰品: {
        头部: '无',
        脖颈: '黑桃项圈',
        左臂: '无',
        右臂: '无',
        腰部: '细银链',
        左腿: '无',
        右腿: '无',
      },
      穿孔: {
        耳朵: '左耳两枚',
        鼻子: '无',
        嘴唇: '无',
        舌头: '无',
        左乳头: '无',
        右乳头: '无',
        肚脐: '无',
        阴蒂: '无',
        尿道: '无',
        左阴唇: '无',
        右阴唇: '无',
        肛门: '无',
      },
      玩具: {
        鼻孔: '无',
        口腔: '无',
        耳道: '无',
        左胸: '无',
        右胸: '无',
        双手: '无',
        双腿: '无',
        阴蒂: '无',
        尿道: '无',
        小穴: '遥控跳蛋',
        肛门: '进阶肛珠',
      },
      衣物状态: {
        破损: '衬衫第三颗扣子松开，裙腰有点歪。',
        污渍: '裙摆内侧有一小块水痕。',
        气味: '淡淡的香水，混着一点体味。',
      },
    },
    性经验: {
      人数: 3,
      次数: 18,
      高潮次数: 11,
      性交次数: 8,
      中出次数: 4,
      出轨性交次数: 5,
      虫姦次数: 2,
      兽姦次数: 1,
      出产次数: 0,
      堕胎次数: 0,
      出产性交次数: 0,
      堕胎性交次数: 0,
      行为: {
        口交: { 次数: 7, 描述: '熟练，会看眼色；深喉还需要按着后颈。' },
        乳交: { 次数: 2, 描述: '敏感，容易脸红。' },
        乳头交: { 次数: 1, 描述: '会抖，但不会躲。' },
        足交: { 次数: 0, 描述: '未开发。' },
        小穴性交: { 次数: 8, 描述: '身体比嘴诚实，夹得很紧。' },
        肛交: { 次数: 1, 描述: '痛，但记住了。' },
      },
      体内精液: { 口中: 0, 胃中: 1, 子宫: 2, 肠道: 0 },
      精液来源: {
        口中: [],
        胃中: ['人类'],
        子宫: ['人类', '魔虫'],
        肠道: [],
      },
      统计项: [
        { id: 'st-partners', 名称: '经历对象数', 次数: 3, 单位: '人', 说明: '累计发生实质性交关系的不同个体/群体数' },
        { id: 'st-total', 名称: '总性行为次数', 次数: 18, 单位: '次', 说明: '全途径互动累计次数' },
        { id: 'st-orgasm', 名称: '高潮次数', 次数: 11, 单位: '次', 说明: '达到明显性高潮的次数' },
        { id: 'st-vaginal', 名称: '性交次数', 次数: 8, 单位: '次', 说明: '小穴插入式性交累计次数' },
        { id: 'st-creampie', 名称: '中出次数', 次数: 4, 单位: '次', 说明: '子宫/小穴内射累计次数' },
        { id: 'st-ntr', 名称: '出轨性交次数', 次数: 5, 单位: '次', 说明: '背德或多重关系下的越界性交' },
        { id: 'st-insect', 名称: '虫姦次数', 次数: 2, 单位: '次', 说明: '与魔虫或幼虫器官交配次数' },
        { id: 'st-beast', 名称: '兽姦次数', 次数: 1, 单位: '次', 说明: '与犬/马等动物交配次数' },
        { id: 'st-birth', 名称: '出产次数', 次数: 0, 单位: '次', 说明: '分娩或产卵排出累计次数' },
        { id: 'st-abort', 名称: '堕胎次数', 次数: 0, 单位: '次', 说明: '人工或强制终止妊娠次数' },
        { id: 'st-birth-sex', 名称: '出产性交次数', 次数: 0, 单位: '次', 说明: '临产/产卵过程中伴随的性交' },
        { id: 'st-abort-sex', 名称: '堕胎性交次数', 次数: 0, 单位: '次', 说明: '堕胎期子宫高敏状态下的性交' },
      ],
      体内精液累计: [
        { id: 'cum-mouth', 部位: '口中', 总量ml: 85, 物种来源: ['人类'] },
        { id: 'cum-stomach', 部位: '胃中', 总量ml: 45, 物种来源: ['人类'] },
        { id: 'cum-uterus', 部位: '子宫', 总量ml: 460, 物种来源: ['人类', '魔虫'] },
        { id: 'cum-anus', 部位: '肠道', 总量ml: 60, 物种来源: ['犬/狼类', '魔虫'] },
      ],
      关系物种: [
        { 类别: '人形生物', 次数: 15, 物种描述: '人类（白人、黄种人、黑人）' },
        { 类别: '动物', 次数: 1, 物种描述: '大型犬类（受训警犬体格）' },
        { 类别: '虫类', 次数: 2, 物种描述: '地下黑甲魔虫' },
        { 类别: '触手', 次数: 0, 物种描述: '暂无接触记录' },
        { 类别: '魔物', 次数: 0, 物种描述: '暂无接触记录（史莱姆等未入内）' },
      ],
      性履历: [
        { id: 'sh-kiss', 行为: '接吻', 第一次: { 地点: '大学礼堂后走廊', 对象: '初恋男友', 部位: '嘴唇', 描述: '仓促而青涩的一吻，唇瓣轻碰后很快分开。' }, 最近: { 地点: '公司 17 楼茶水间', 对象: '周屿', 部位: '嘴唇与舌尖', 描述: '被按在流理台边深吻，口腔里全是命令后的驯服味。' } },
        { id: 'sh-vaginal', 行为: '性交', 第一次: { 地点: '合租公寓卧室', 对象: '前男友', 部位: '男性肉棒', 描述: '紧张到全程抓紧床单，结束后小腹隐隐发酸。' }, 最近: { 地点: '加班夜会议室', 对象: '周屿', 部位: '粗硬肉棒', 描述: '伏在会议长桌上被顶到最深处，边喘边报出系统编号。' } },
        { id: 'sh-anal', 行为: '后庭', 第一次: { 地点: '夜潮沙龙隔间', 对象: '地下调教师', 部位: '润滑涂抹的异种器物', 描述: '强行撑开括约肌时疼得眼眶发红，却被按住腰慢慢适应。' }, 最近: { 地点: '夜潮沙龙隔间', 对象: '同上', 部位: '进阶肛珠', 描述: '已经习惯逐节吞入，抽动时不再先感到痛而是先发热。' } },
        { id: 'sh-hand', 行为: '手交', 第一次: { 地点: '晚自习教室', 对象: '同级男生', 部位: '炙热性器', 描述: '手指生涩地摸索滚烫皮肤，指节很快被前液沾湿。' }, 最近: { 地点: '地下室包厢', 对象: '数名客人', 部位: '双手交替抚弄', 描述: '学会同时用掌心和指腹搓磨柱身与囊袋，掌握射精节奏。' } },
        { id: 'sh-oral', 行为: '口交', 第一次: { 地点: '办公室茶水间', 对象: '周屿', 部位: '龟头与柱身', 描述: '第一次在公司差点被推门撞见，含住时喉咙发紧。' }, 最近: { 地点: '酒吧后巷', 对象: '未知黑人男性', 部位: '粗硕黑肉棒', 描述: '按着后颈直接抵进咽喉深处，学会主动压低舌根吞吐。' } },
        { id: 'sh-tit', 行为: '乳交', 第一次: { 地点: '酒店落地窗前', 对象: '周屿', 部位: '双乳乳沟', 描述: '靠软肉夹住滚烫柱身来回磨蹭，每次顶到锁骨都让乳尖泛红。' }, 最近: { 地点: '加班夜茶水间', 对象: '周屿', 部位: 'E 罩杯胸乳', 描述: '升级罩杯后能严密包住大半柱身，伴随舔舐龟头冠沟。' } },
        { id: 'sh-foot', 行为: '足交', 第一次: { 地点: '', 对象: '', 部位: '', 描述: '尚未有过足交经历。' }, 最近: { 地点: '', 对象: '', 部位: '', 描述: '暂无最近记录。' } },
        { id: 'sh-bukkake', 行为: '精浴', 第一次: { 地点: '暗巷临时隔间', 对象: '多名陌生男性', 部位: '胸口与小腹', 描述: '腥热浓浊的液体一股股泼在皮肤上，冷掉后留下发亮的痕。' }, 最近: { 地点: '暗巷临时隔间', 对象: '同上', 部位: '腰侧黑桃烙印周边', 描述: '浓白浊液顺着黑桃纹路淌进裙腰里。' } },
        { id: 'sh-facial', 行为: '颜射', 第一次: { 地点: '私密摄影棚', 对象: '顾言的约拍搭档', 部位: '鼻梁与眼下小痣', 描述: '热液猝不及防溅在脸颊和睫毛上，被迫睁着眼面对镜头。' }, 最近: { 地点: '私密摄影棚', 对象: '同上', 部位: '双颊与嘴角', 描述: '不再躲闪镜头，甚至能带着精渍顺从微笑。' } },
        { id: 'sh-swallow', 行为: '吞精', 第一次: { 地点: '酒店浴室', 对象: '周屿', 部位: '口腔深喉咽下', 描述: '腥涩味冲得眼角渗泪，还是在指令下分两口吞进胃里。' }, 最近: { 地点: '酒吧后巷', 对象: '未知黑人男性', 部位: '喉口直灌', 描述: '滚烫浓精直接射进食道，胃里泛起沉沉的暖意。' } },
        { id: 'sh-creampie', 行为: '中出', 第一次: { 地点: '会议室长桌', 对象: '周屿', 部位: '子宫颈口深处', 描述: '第一股热流打在宫口时小腹猛地一缩，浑身脱力趴在桌上。' }, 最近: { 地点: '地下虫巢祭坛', 对象: '黑甲魔虫', 部位: '软化后的子宫内壁', 描述: '粘稠微凉的虫精伴随卵粒直接顶开软化宫口灌满内腔。' } },
        { id: 'sh-anal-cream', 行为: '后庭中出', 第一次: { 地点: '地下暗房', 对象: '大型受训犬', 部位: '直肠深处', 描述: '后穴锁结卡住无法挣脱，被连续灌入滚烫兽精直到小腹发胀。' }, 最近: { 地点: '地下暗房', 对象: '大型受训犬', 部位: '肠道深处', 描述: '括约肌记住了被撑满封住的感觉，抽出后依然微微合不拢。' } },
      ],
    },
    社交: {
      人物列表: [
        {
          id: 'npc-zhouyu',
          人物: '周屿',
          身份: '部门主管',
          种族: '人类',
          里身份: '夜潮沙龙特邀支配者',
          外貌: '剪裁合身的深灰西装，腕表金属扣总是擦得锃亮，镜片后眼神冷静锐利。',
          性格口癖: '习惯低声吩咐，爱用「你先自己看清楚再回答」逼对方主动低头。',
          关系阶段: '知情施压 · 隐秘支配',
          重要度: '核心',
          在场: true,
          锁定: true,
          好感: 72,
          支配: 80,
          疑虑: 60,
          描述: '知道系统存在；不急着拆穿，喜欢在办公室和加班夜里看她自己承认。',
          关键事件: [
            { 时间: '11-05', 事件: '加班夜茶水间抓到跳蛋嗡鸣却没有拆穿，替她整理了衬衫领口。', 影响: '支配 +15 · 疑虑 +10' },
            { 时间: '11-09', 事件: '会议室长桌要求她复述系统编号，彻底坐实单向知情优势。', 影响: '确立办公室隐秘主从张力' },
          ],
        },
        {
          id: 'npc-linxue',
          人物: '林雪',
          身份: '大学室友 / 邻座同事',
          种族: '人类',
          里身份: '尚无里身份（纯表世界熟人）',
          外貌: '齐肩栗发，笑起来有酒窝，常背帆布包带一盒薄荷糖。',
          性格口癖: '讲话轻快关切，常问「晚晚你昨晚怎么又加班到这么晚？」',
          关系阶段: '亲密闺蜜 · 隐约生疑',
          重要度: '重要',
          在场: false,
          锁定: false,
          好感: 68,
          支配: 12,
          疑虑: 25,
          描述: '表世界熟人，总觉得林晚最近回家越来越晚，对她的白衬衫领口起过疑。',
          关键事件: [
            { 时间: '11-08', 事件: '在阳台瞥见晾晒的半透开裆连裤袜，半信半疑听过一次敷衍解释。', 影响: '疑虑 +12' },
          ],
        },
        {
          id: 'npc-guyan',
          人物: '顾言',
          身份: '地下暗房摄影师',
          种族: '人类',
          里身份: '暗网「QOS 档案」约拍主理',
          外貌: '黑框眼镜配宽松工装外套，指腹常沾着显影液气味。',
          性格口癖: '语速不紧不慢：「别躲光，抬头看镜头就好。」',
          关系阶段: '隐秘摄影约拍者',
          重要度: '阶段',
          在场: false,
          锁定: false,
          好感: 45,
          支配: 52,
          疑虑: 18,
          描述: '只见过「临湾黑桃 Q」的腰侧黑桃烙印与未露正脸的身段，多次约拍更高尺度专辑。',
          关键事件: [
            { 时间: '11-07', 事件: '完成黑桃烙印特写与未露脸颜射棚拍成片。', 影响: '暗面知名度 +18' },
          ],
        },
      ],
      风评: {
        表世界: {
          总体评价: '工作认真、略显内向的年轻广告文案，同事与家人眼里守规矩的清白白领。',
          身份标签: '乖巧职场白领',
          曝光度: 18,
          维度: {
            职场与学校: '按时交稿、不大爱凑热闹，但加班从不推辞；大学期间也是普通乖女生印象。',
            家庭亲友: '父母以为她只是最近项目忙常加班，周末回家穿得十分保守。',
            公众日常: '白衬衫与及膝包臀裙是她的安全壳，没人能把白天克制的她和夜晚联系起来。',
          },
        },
        里世界: {
          总体评价: '深夜街区与私密群组里小有名气的「临湾黑桃 Q」，未露正脸的擦边与服从视频在暗网流传。',
          暗面代号: '临湾黑桃 Q / 27 号温顺母畜',
          知名度: 64,
          维度: {
            网络暗面: '匿名账号已有数千名订阅者专门截帧分析她腰侧黑桃烙印与颤抖幅度。',
            地下圈子: '几名知情支配者与夜潮沙龙常客把她列为高配合度的可调教目标。',
            异种与特殊传闻: '旧城区地下巷传闻有位女性承受过虫卵留存而不崩溃，正被沙龙暗中留意。',
          },
        },
        掉马风险: 32,
        关联线索: '部门主管周屿已掌握全套里外反差；室友林雪曾在阳台见过半透蕾丝衣物与奇怪润滑液瓶。',
      },
    },
    性癖: {
      列表: [
        {
          id: 'fetish_gaze',
          名称: '视线羞辱与被注视',
          类别: '精神/露出',
          等级: 3,
          经验: 185,
          关联行为: ['公开场合', '口交'],
          描述: '被审视、讨论或隔着镜头打量时呼吸会先乱，羞耻感很快转成分泌物。',
          觉醒癖好: '在茶水间或电梯玻璃反光里察觉目光停驻时，大腿内侧会先条件反射收紧。',
          三态切片: {
            日常态: '遇到工位旁同事多看一眼白衬衫领口，指节立刻发凉却不自觉挺直腰背。',
            执勤战斗态: '越是众目睽睽下的审视与喝斥，越容易分神夹紧裙下异物。',
            亲密态: '要求被开灯或对着镜面审视全程反应，眼神交汇时更易高潮。',
          },
        },
        {
          id: 'fetish_sub',
          名称: '绝对服从与命令',
          类别: '支配/调教',
          等级: 4,
          经验: 320,
          关联行为: ['口交', '小穴性交'],
          描述: '听到不容置疑的低声指令时，身体先于理性松开防线。',
          觉醒癖好: '听到冷静低沉的二字命令句时，先屏住呼吸再本能点头顺从。',
          三态切片: {
            日常态: '会议室被点名汇报时习惯先把下巴微收，姿态透出下属之外的恭顺。',
            执勤战斗态: '一旦对手厉声喝止动作，防线与反抗气势瞬间出现一秒迟滞。',
            亲密态: '无需前戏，单凭口令切换姿势就能把全身肌肉放松迎合。',
          },
        },
        { id: 'fetish_creampie', 名称: '内射与子宫占领', 类别: '肉体/生殖', 等级: 2, 经验: 95, 关联行为: ['中出次数', '虫姦次数'], 描述: '被热液灌满子宫深处时会产生眩晕式的归属感。' },
        { id: 'fetish_exhibit', 名称: '日常隐秘露出', 类别: '精神/露出', 等级: 1, 经验: 35, 关联行为: ['公开场合'], 描述: '穿着正经衬衫却在裙下藏着跳蛋与空档袜时心跳停不下来。' },
        { id: 'fetish_xeno', 名称: '异种温床适应', 类别: '特殊/异种', 等级: 2, 经验: 78, 关联行为: ['虫姦次数', '兽姦次数'], 描述: '对非人触须与产卵胀满的排斥感大幅减弱，身体开始记住所留存的温度。' },
      ],
    },
    技能与称号: {
      常规技能: [
        { id: 'sk_copy', 名称: '商业文案撰稿', 等级: 'Lv.3 熟稔', 类别: '职场', 描述: '擅长话术包装与临场掩饰，在会议室里声音发颤也能圆回来。' },
        { id: 'sk_obs', 名称: '察言观色', 等级: 'Lv.2 敏锐', 类别: '社交', 描述: '能第一时间判断周围视线落点，提前调整坐姿遮住敏感征兆。' },
        { id: 'sk_cook', 名称: '家常料理与茶水接待', 等级: 'Lv.2 熟练', 类别: '生活', 描述: '熟练泡咖啡与料理便当，是表世界乖巧女白领人设的基础。' },
      ],
      色情技能: [
        { id: 'esk_bj', 名称: '深喉与舌面奉仕', 等级: 'Lv.3 精熟', 关联: '口交 7 次', 描述: '懂得收起齿列并以舌面主动裹住柱身，降低深喉时的干呕反射。' },
        { id: 'esk_clamp', 名称: '内壁吸吮与榨取', 等级: 'Lv.3 本能', 关联: '小穴性交 8 次', 描述: '腔壁在高潮边缘会自动节律收缩，抽离时把液体含得更深。' },
        { id: 'esk_cam', 名称: '镜头媚态管理', 等级: 'Lv.2 觉醒', 关联: '被注视 / 公开场合', 描述: '即便腿根发软也能下意识摆出适合偷拍或打光审视的角度。' },
      ],
      称号成就: [
        { id: 'title_first_sub', 名称: '初次公开屈服', 品质: '稀有', 佩戴: true, 来源: '加班夜会议室公开服从事件', 效果: '在半公开场合或上级面前，服从判定提升，羞耻抵抗下降。' },
        { id: 'title_spade_mark', 名称: '黑桃烙印持有者', 品质: '核心', 佩戴: true, 来源: '系统初始烙印觉醒', 效果: '腰侧黑桃印记使里世界曝光增速上升，更容易吸引特定支配者。' },
        { id: 'title_brood', 名称: '温顺育卵皿', 品质: '特殊', 佩戴: false, 来源: '首次异种虫卵滞留满 24 小时', 效果: '提高子宫内容物耐受上限，轻微发情状态的触发阈值降低。' },
      ],
    },
    关系: {
      人物列表: [
        { 人物: '周屿', 身份: '部门主管', 好感: 72, 支配: 80, 疑虑: 60, 描述: '知道系统存在；不急着拆穿，喜欢看她自己承认。' },
      ],
      性关系对象: [
        { 人物: '周屿', 种族: '人类', 次数: 8, 描述: '办公室与酒店；最后一次是在加班后的会议室。' },
        { 人物: '未知黑人男性', 种族: '人类', 次数: 3, 描述: '酒吧后巷；没有留名，只留下了气味。' },
      ],
      风评: {
        在校: '普通，不太起眼。',
        社交: '开始被议论，但还没有人拿到实证。',
        网络: '小范围流传，照片没有露脸。',
        家庭: '以为她只是最近加班多。',
      },
      性癖标签: ['被注视', '服从', '公开场合', '语言羞辱'],
    },
    特质: {
      色情天赋: ['深喉', '潮吹', '镜头感'],
      常规技能: ['文案', '察言观色'],
      称号成就: ['第一次公开服从'],
    },
  },
  系统: {
    名称: '沙盒终端',
    投影模式: '纯终端',
    投影自定义描述: '',
    作弊模式: false,
    开启骰子检定: true,
    叙事设置: {
      人称: '第三人称',
      篇幅预设: 'standard',
      启用四行动美化: true,
    },
    线索簿: [
      {
        id: 'clue-salon-card',
        标题: '夜潮沙龙周五前庭暗语',
        来源: '协会通行证背面笔迹',
        地点: '旧港区夜潮沙龙地下入口',
        摘要: '黑卡背面标注了周五 23:30 之后的敲门节奏与口令，据说里面开放异种与兽类展区。',
        相关主题: '异种肉便器 / 兽妻线',
        状态: '待探索',
        记录时间: '11-09 23:10',
      },
      {
        id: 'clue-office-cam',
        标题: '17 楼会议室备用监控死角',
        来源: '周屿的暗示',
        地点: '公司 17 楼南侧小会议室',
        摘要: '茶水间门口视角正对着走廊转角玻璃反光，若动作过大随时可能被加班同事瞥见。',
        相关主题: '日常色气困境',
        状态: '待探索',
        记录时间: '11-10 21:40',
      },
    ],
    过往任务: [
      {
        id: 'past-m006',
        编号: 'M-006',
        标题: '连续三日穿着镂空内衣上班不被同事拆穿',
        类型: '主线',
        结局: '已完成',
        奖惩摘要: '获得 480 积分，表世界曝光度未显著上升',
        归档时间: '11-08 21:00',
      },
    ],
    接口设置: {
      模式: 'follow_main',
      变量API: { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' },
      生成API: { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' },
    },
    C1: {
      启用: false,
      自动: true,
      冷却秒: 4,
      最后处理消息: '',
      最后运行: '',
      最后结果: '未运行',
      运行次数: 0,
    },
    C2: {
      启用: false,
      模式: '只读',
      卡片哈希: '',
      插件哈希: '',
      差异: 0,
      冲突: 0,
      最后读取: '',
      最后同步: '',
      最后结果: '未连接',
      写入次数: 0,
    },
    主推主题: 'monster_rbq',
    激活主题线: ['bnwo_queen', 'insect_wife', 'monster_rbq'],
    主题线: {
      bnwo_queen: {
        名称: '媚黑女王', 图标: 'bnwo', 状态: '暂停', 阶段: '第 6 阶', 称号: '黑桃皇后预备',
        主进度标签: '媚黑度', 主进度: 46, 阶段定性: '已刻下腰侧黑桃印记，在羞耻与臣服之间反复动摇。',
        简介: '城市夜场、黑桃皇后、QOS/BNWO 秩序。',
      },
      insect_wife: {
        名称: '虫妻线', 图标: 'insect', 状态: '暂停', 阶段: 'T6', 称号: '虫姦出轨堕胎',
        主进度标签: '虫巢同化度', 主进度: 62, 阶段定性: '子宫内壁已适应虫精与虫卵温床，卵巢节律开始偏转。',
        简介: '地下虫巢、虫精中毒与虫巢苗床。',
      },
      monster_rbq: {
        名称: '异种肉便器', 图标: 'monster', 状态: '激活', 阶段: 'M7', 称号: '协会受印',
        主进度标签: '肉便器驯化度', 主进度: 64, 阶段定性: '皮肤生出淡淡黏液膜，对粗大异物出现本能迎合反射。',
        简介: '地下异种、冒险者协会、夜潮沙龙与黑市。',
      },
      dog_wife: {
        名称: '犬妻', 图标: 'dog', 状态: '暂停', 阶段: 'D2', 称号: '被饲',
        主进度标签: '犬妻驯化度', 主进度: 22, 阶段定性: '记住犬科压迫与锁结热胀，尚未缔结专属犬妻契约。',
        简介: '兽妻线分支之一：对犬科气味、锁结与支配秩序的从属驯化。',
      },
      horse_wife: {
        名称: '马妻', 图标: 'horse', 状态: '暂停', 阶段: 'H2', 称号: '初交',
        主进度标签: '马妻臣服度', 主进度: 18, 阶段定性: '仅停留在惊惧与剧烈撑张记忆阶段，尚未越过成妻阈值。',
        简介: '兽妻线分支之一：面对庞大马科体格时的极端顺从与承载开发。',
      },
    },
    主题进度: {
      bnwo_queen: { 主进度: 46 },
      insect_wife: { 主进度: 62 },
      monster_rbq: { 主进度: 64 },
      dog_wife: { 主进度: 22 },
      horse_wife: { 主进度: 18 },
    },
    主线任务: {
      编号: 'M-007', 标题: '在加班夜完成一次公开的服从', 时限: '今晚 23:00 前',
      目标: '让至少一名同事听见你承认「我是系统的东西」。',
      判定: '被听见且未被拆穿。', 奖励: '300 积分 + 黑桃发圈', 惩罚: '主进度 -5',
    },
    支线任务: [
      { 编号: 'S-012', 标题: '把跳蛋开到中档，撑过整场会议', 时限: '明天', 奖励: '60 CR', 惩罚: '无' },
      { 编号: 'S-013', 标题: '让周屿替你整理一次项圈', 时限: '三天内', 奖励: '黑桃发圈 ×1', 惩罚: '-20 CR' },
    ],
    商店: {
      分类标签: ['全部', '上衣', '下装', '内衣', '情趣制服', '道具', '饰品', '消耗品', '服务'],
      货架: [
        { 编号: 'SH-001', 名称: '进阶肛珠', 类目: '道具', 部位标签: ['后穴'], 简介: '逐颗渐入，前三颗微胀，后两颗还在体外；体外端有拉环。', 价格: 820, 库存: 3, 效果: '开发度 +6', 状态: '在售' },
        { 编号: 'SH-002', 名称: '较大的犬类锁结肛塞', 类目: '道具', 部位标签: ['后穴'], 简介: '较大塞体，进入时撑开，膨胀后锁结卡住，拔出前会有一阵明显的酸胀。', 价格: 680, 库存: 2, 效果: '扩张 +4 / 服从 +2', 状态: '在售' },
        { 编号: 'SH-003', 名称: '遥控跳蛋', 类目: '道具', 部位标签: ['小穴', '阴蒂'], 简介: '手机控制，三档震动；信号范围十米，静音模式仍有一点点嗡鸣。', 价格: 400, 库存: 5, 效果: '敏感度 +2', 状态: '在售' },
        { 编号: 'SH-004', 名称: '黑桃项圈', 类目: '饰品', 部位标签: ['颈部'], 简介: '刻着编号的皮革项圈，可锁紧并留下浅浅的压痕；钥匙由主人保管。', 价格: 260, 库存: 1, 效果: '服从 +3', 状态: '在售' },
        { 编号: 'SH-005', 名称: '避孕套发圈', 类目: '饰品', 部位标签: ['头发', '手腕'], 简介: '把使用过的避孕套扎在发束上，数量随次数增加；也可以串成腰链或腿环。', 价格: 120, 库存: 9, 效果: '媚黑度 +1', 状态: '在售' },
        { 编号: 'SH-006', 名称: '黑色蕾丝开裆连裤袜', 类目: '内衣', 部位标签: ['腿部', '下体'], 简介: '40D 哑光黑，裆部可开合；腰头有暗扣，穿在包臀裙里不会显出边。', 价格: 340, 库存: 4, 效果: '露出 +2', 状态: '在售' },
        { 编号: 'SH-007', 名称: '细跟束缚高跟鞋', 类目: '下装', 部位标签: ['足部'], 简介: '10cm 细跟，脚踝有可锁扣带；站久了小腿会发抖，走路时只能小步。', 价格: 520, 库存: 2, 效果: '服从 +2', 状态: '在售' },
        { 编号: 'SH-008', 名称: '子宫保暖栓', 类目: '道具', 部位标签: ['子宫'], 简介: '温热的小栓体，进入后持续散发低热；取出后会有短暂的空虚感。', 价格: 760, 库存: 1, 效果: '子宫开发 +3', 状态: '在售' },
        { 编号: 'SH-009', 名称: '异种黏液润滑剂', 类目: '消耗品', 部位标签: ['小穴', '后穴'], 简介: '半透明、拉丝很长；接触体温后变得更滑，带一点腥甜气味。', 价格: 180, 库存: 12, 效果: '润滑 / 敏感 +1', 状态: '在售' },
        { 编号: 'SH-010', 名称: '协会临时通行证', 类目: '服务', 部位标签: [], 简介: '夜潮沙龙发放的临时纸卡，背面印着地下城前庭的入口地图与暗号。', 价格: 900, 库存: 1, 效果: '解锁地下城前庭', 状态: '在售' },
        { 编号: 'SH-011', 名称: '高叉紧身衣', 类目: '上衣', 部位标签: ['情趣制服', '胸部', '腰部'], 简介: '黑色高叉连体衣，肩带可调，腰侧镂空；布料有弹性，贴身但不勒。', 价格: 460, 库存: 3, 效果: '露出 +3', 状态: '在售' },
        { 编号: 'SH-012', 名称: '半透白衬衫', 类目: '上衣', 部位标签: ['胸部'], 简介: '薄到能看见内衣轮廓的白衬衫，扣子少一颗；袖口有淡淡的洗衣液味。', 价格: 220, 库存: 6, 效果: '羞耻 +1', 状态: '在售' },
        { 编号: 'SH-013', 名称: '皮革束腰', 类目: '上衣', 部位标签: ['腰部'], 简介: '硬挺的黑色皮革束腰，后侧有拉绳；收紧后呼吸变浅，坐下时会顶住肋骨。', 价格: 580, 库存: 2, 效果: '体态 +2', 状态: '在售' },
        { 编号: 'SH-014', 名称: '开裆包臀裙', 类目: '下装', 部位标签: ['臀部', '下体'], 简介: '从后面看是普通包臀裙，内侧有暗扣；走路时裙摆会贴着腿根摩擦。', 价格: 380, 库存: 4, 效果: '露出 +2', 状态: '在售' },
        { 编号: 'SH-015', 名称: '蕾丝吊带袜', 类目: '内衣', 部位标签: ['腿部'], 简介: '黑色蕾丝边，吊带可调；袜口会在腿上留一圈浅浅的印。', 价格: 260, 库存: 5, 效果: '敏感 +1', 状态: '在售' },
        { 编号: 'SH-016', 名称: '无钢圈薄杯胸罩', 类目: '内衣', 部位标签: ['胸部'], 简介: '薄杯，几乎没有支撑；乳头被布料蹭到时会很明显。', 价格: 180, 库存: 8, 效果: '敏感 +1', 状态: '在售' },
        { 编号: 'SH-017', 名称: '女仆围裙套装', 类目: '情趣制服', 部位标签: ['全身'], 简介: '短围裙、荷叶边头饰和腿环；围裙只遮住正面，转身时会露出后背。', 价格: 640, 库存: 2, 效果: '角色感 +2', 状态: '在售' },
        { 编号: 'SH-018', 名称: '护士服开襟款', 类目: '情趣制服', 部位标签: ['胸部', '腰部'], 简介: '白色短款，前襟用暗扣固定；扣子松开时会露出里面的黑色内衣。', 价格: 600, 库存: 2, 效果: '角色感 +2', 状态: '在售' },
        { 编号: 'SH-019', 名称: '口塞', 类目: '道具', 部位标签: ['口穴'], 简介: '硅胶口球，带透气孔；戴上后只能发出含糊的声音，唾液会顺着嘴角流下来。', 价格: 150, 库存: 6, 效果: '口穴开发 +2', 状态: '在售' },
        { 编号: 'SH-020', 名称: '深喉训练器', 类目: '道具', 部位标签: ['口穴', '咽喉'], 简介: '弧形硅胶棒，末端有防滑握把；长度刚好到喉口，角度需要慢慢找。', 价格: 420, 库存: 3, 效果: '深喉熟练 +3', 状态: '在售' },
        { 编号: 'SH-021', 名称: '祝福肛珠', 类目: '道具', 部位标签: ['后穴'], 简介: '每一节都比前一节大一点，末端刻着任务编号；完成一节才会亮起下一节的刻度。', 价格: 880, 库存: 1, 效果: '任务进度 +1', 状态: '在售' },
        { 编号: 'SH-022', 名称: '精液收集瓶', 类目: '消耗品', 部位标签: ['口腔', '子宫'], 简介: '小玻璃瓶，瓶口有软硅胶；可以收集也可以标记来源，瓶身能写日期。', 价格: 90, 库存: 10, 效果: '记录 +1', 状态: '在售' },
        { 编号: 'SH-023', 名称: '夜潮沙龙入场券', 类目: '服务', 部位标签: [], 简介: '黑色卡纸，烫金边；持券可以在周五晚进入地下城前庭的公开区。', 价格: 700, 库存: 2, 效果: '解锁沙龙', 状态: '在售' },
        { 编号: 'SH-024', 名称: '黑桃腿环', 类目: '饰品', 部位标签: ['腿部'], 简介: '黑色皮革腿环，内侧有软垫；走路时会轻轻勒住大腿，坐久了会留下印。', 价格: 200, 库存: 4, 效果: '服从 +1', 状态: '在售' },
      ],
      背包: [
        { 名称: '避孕套发圈', 类目: '饰品', 数量: 1, 状态: '已佩戴', 描述: '黑色发圈，串着用过的避孕套；每多一个就多一枚结。', 特殊: { 类型: '计数', 避孕套数量: 4, 上限: 10, 精液来源: ['周屿', '未知黑人男性'] } },
        { 名称: '进阶肛珠', 类目: '道具', 数量: 1, 状态: '已塞入', 描述: '五节渐进式肛珠，体外端有拉环。', 特殊: { 类型: '阶段', 当前节数: 3, 总节数: 5, 当前尺寸: '中号', 任务进度: '3 / 5' } },
        { 名称: '祝福肛珠', 类目: '道具', 数量: 1, 状态: '待使用', 描述: '刻着任务编号的祝福道具，完成阶段才会亮起下一节。', 特殊: { 类型: '任务', 当前节数: 2, 总节数: 7, 当前尺寸: '小号', 任务进度: '2 / 7' } },
        { 名称: '黑桃项圈', 类目: '饰品', 数量: 1, 状态: '已佩戴', 阶段: 'Lv.2 · 带锁', 词条标签: ['黑桃刻印', '密钥掌控'], 描述: '刻着 HQ-031 的皮革项圈。', 特殊: { 类型: '标记', 编号: 'HQ-031', 钥匙持有者: '周屿' } },
        { 名称: '遥控跳蛋', 类目: '道具', 数量: 1, 状态: '已塞入', 阶段: 'Lv.1 · 三档无线', 词条标签: ['日常隐蔽', '振动刺激'], 描述: '手机控制，三档震动。', 特殊: { 类型: '档位', 当前档位: 2, 最高档位: 3, 剩余电量: '78%' } },
        { 名称: '黑色蕾丝开裆连裤袜', 类目: '内衣', 数量: 1, 状态: '已穿戴', 描述: '40D 哑光黑，裆部可开合。', 特殊: null },
      ],
    },
    记录: {
      改造时间线: [
        { 时间: '11-06 22:10', 部位: '子宫', 改造: '异种适配', 阶段: 'M6', 来源: '异种肉便器', 状态: '永久', 标签: ['异种', '腔室'], 备注: '子宫内壁出现环状褶皱，容纳上限提高；被异种精液灌满后，收缩速度比之前慢，但回缩时会把触感留得更久。' },
        { 时间: '11-07 01:35', 部位: '肠道', 改造: '触手扩张', 阶段: 'M5', 来源: '异种肉便器', 状态: '永久', 标签: ['异种', '触手'], 备注: '肠道壁被反复撑开又收紧，恢复速度变慢；遇到粗大异种时不再先疼，而是先热。' },
        { 时间: '11-08 03:20', 部位: '乳房', 改造: '泌乳启动', 阶段: 'M6', 来源: '异种肉便器', 状态: '永久', 标签: ['异种', '泌乳'], 备注: '乳腺被异种精液和催情素共同刺激后开始泌乳，量不大；闻到异种气味时会先渗出来。' },
        { 时间: '11-09 23:45', 部位: '皮肤', 改造: '黏液膜', 阶段: 'M6', 来源: '异种肉便器', 状态: '永久', 标签: ['异种', '皮肤'], 备注: '小腹和腿根被黏液膜覆盖，出汗时带一点甜腥；衣服摩擦会留下淡红痕。' },
        { 时间: '11-10 21:10', 部位: '子宫', 改造: '虫卵附着', 阶段: 'M5', 来源: '虫妻线', 状态: '永久', 标签: ['虫妻', '虫卵'], 备注: '虫卵附着在子宫内壁，B 超看不见，但夜里会有细小的蠕动感。' },
      ],
      装备档案: [
        { 名称: '避孕套发圈', 来源: '系统商城', 状态: '已装备', 特殊: { 类型: '计数', 避孕套数量: 4, 上限: 10, 精液来源: ['周屿', '未知黑人男性'] }, 备注: '只记录特殊装备。' },
        { 名称: '进阶肛珠', 来源: '系统商城', 状态: '已装备', 特殊: { 类型: '阶段', 当前节数: 3, 总节数: 5, 当前尺寸: '中号', 任务进度: '3 / 5' }, 备注: '插入后不重复计数；换尺寸时更新状态。' },
        { 名称: '祝福肛珠', 来源: '任务奖励', 状态: '未装备', 特殊: { 类型: '任务', 当前节数: 2, 总节数: 7, 当前尺寸: '小号', 任务进度: '2 / 7' }, 备注: '任务进度与节数分开记录。' },
      ],
      计数: [
        { 名称: '避孕套发圈计数', 当前: 4, 上限: 10 },
        { 名称: '欠款', 当前: 120, 上限: null },
      ],
      事件: [
        { 时间: '10-31', 内容: '第一次被看到乳头变硬。' },
        { 时间: '11-01', 内容: '系统要求她在便利店承认归属。' },
      ],
      其他记录: '临时标记：今晚 23:00 前有效。',
    },
  },
  世界: {
    时间: '22:41',
    地点: '公司 17 楼茶水间',
    环境: '雨，空调有点冷',
    幻想模式: '关闭',
    色情值: 15,
    色情值锁定: true,
    当前遭遇: {
      激活: false,
      名称: '',
      威胁等级: 1,
      敌方韧性: 100,
      脱困进度: 0,
      核心主题: [],
      备注: '',
    },
    剧情引擎: {
      当前阶段: '日常色气困境',
      锁死当前阶段: false,
      下一阶段预设: '都市探索与传闻',
      节奏备注: '',
    },
  },
};

return { DEMO_STATE };
})();

// ---- lib/store.js ----
const { Store, normalizeState, dedupeState, getPath, setPath } = (() => {



const KEY = 'hq_system_v7_';
const clone = (value) => JSON.parse(JSON.stringify(value));

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function getPath(root, path) {
  const parts = String(path || '').replace(/^\//, '').split('/').filter(Boolean);
  let node = root;
  for (const part of parts) {
    if (node == null) return undefined;
    node = node[part];
  }
  return node;
}

function setPath(root, path, value) {
  const parts = String(path || '').replace(/^\//, '').split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((part) => part === '__proto__' || part === 'prototype' || part === 'constructor')) return false;
  let node = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isObject(node[part]) && !Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  return true;
}

function dedupeBy(list, keyFn) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter((item) => {
    const key = keyFn(item);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupeState(state) {
  try {
    state.系统.激活主题线 = [...new Set((state.系统.激活主题线 || []).filter(Boolean))];
    const people = state.宿主?.关系?.人物列表;
    if (state.宿主?.关系) {
      state.宿主.关系.人物列表 = dedupeBy(people, (p) => p && (p.人物 || p.姓名 || p.名字 || p.名称));
      state.宿主.关系.性关系对象 = dedupeBy(state.宿主.关系.性关系对象, (p) => p && (p.人物 || p.对象 || p.姓名 || p.名称));
    }
    if (state.宿主?.社交) {
      state.宿主.社交.人物列表 = dedupeBy(state.宿主.社交.人物列表, (p) => p && (p.id || p.人物));
    }
    if (Array.isArray(state.宿主?.身体?.催眠)) {
      state.宿主.身体.催眠 = dedupeBy(state.宿主.身体.催眠, (h) => h && (h.id || `${h.词条名 || ''}|${h.类型 || ''}|${h.内容 || ''}`));
    }
    if (Array.isArray(state.系统?.线索簿)) {
      state.系统.线索簿 = dedupeBy(state.系统.线索簿, (c) => c && (c.id || c.标题));
    }
    if (Array.isArray(state.系统?.过往任务)) {
      state.系统.过往任务 = dedupeBy(state.系统.过往任务, (t) => t && (t.id || `${t.编号 || ''}|${t.标题 || ''}`));
    }
    if (state.宿主?.性癖) {
      state.宿主.性癖.列表 = dedupeBy(state.宿主.性癖.列表, (f) => f && (f.id || f.名称));
    }
    if (state.宿主?.技能与称号) {
      state.宿主.技能与称号.常规技能 = dedupeBy(state.宿主.技能与称号.常规技能, (s) => s && (s.id || s.名称));
      state.宿主.技能与称号.色情技能 = dedupeBy(state.宿主.技能与称号.色情技能, (s) => s && (s.id || s.名称));
      state.宿主.技能与称号.称号成就 = dedupeBy(state.宿主.技能与称号.称号成就, (s) => s && (s.id || s.名称));
    }
    const equip = state.系统?.记录?.装备档案;
    state.系统.记录.装备档案 = dedupeBy(equip, (e) => e && (e.名称 || e.编号));
    const timeline = state.系统?.记录?.改造时间线;
    state.系统.记录.改造时间线 = dedupeBy(timeline, (t) => t && `${t.时间 || ''}|${t.部位 || ''}|${t.改造 || ''}`);
    const shelf = state.系统?.商店?.货架;
    state.系统.商店.货架 = dedupeBy(shelf, (item) => item && (item.编号 || item.名称));
  } catch {}
  return state;
}

function normalizeC1(raw) {
  const c = isObject(raw) ? raw : {};
  return {
    启用: Boolean(c.启用),
    自动: c.自动 !== false,
    冷却秒: Math.min(30, Math.max(1, Number(c.冷却秒) || 4)),
    最后处理消息: String(c.最后处理消息 || ''),
    最后运行: String(c.最后运行 || ''),
    最后结果: String(c.最后结果 || '未运行'),
    运行次数: Math.max(0, Number(c.运行次数) || 0),
  };
}

function normalizeC2(raw) {
  const c = isObject(raw) ? raw : {};
  return {
    启用: Boolean(c.启用),
    模式: c.模式 === '可写' ? '可写' : '只读',
    卡片哈希: String(c.卡片哈希 || ''),
    插件哈希: String(c.插件哈希 || ''),
    差异: Math.max(0, Number(c.差异) || 0),
    冲突: Math.max(0, Number(c.冲突) || 0),
    最后读取: String(c.最后读取 || ''),
    最后同步: String(c.最后同步 || ''),
    最后结果: String(c.最后结果 || '未连接'),
    写入次数: Math.max(0, Number(c.写入次数) || 0),
  };
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeC3(raw) {
  const c = isObject(raw) ? raw : {};
  const today = new Date().toISOString().slice(0, 10);
  const sameDay = c.日期 === today;
  const retry = isObject(c.重试) ? c.重试 : {};
  const audit = Array.isArray(c.审计) ? c.审计.slice(-20).filter(isObject).map((row) => ({
    时间: String(row.时间 || ''),
    消息: String(row.消息 || ''),
    模式: String(row.模式 || 'auto'),
    结果: String(row.结果 || ''),
    应用: Math.max(0, Number(row.应用) || 0),
    拒绝: Math.max(0, Number(row.拒绝) || 0),
    冲突: Boolean(row.冲突),
  })) : [];
  return {
    启用: c.启用 !== false,
    每日上限: Math.round(clampNumber(c.每日上限, 5, 200, 40)),
    日期: today,
    今日次数: sameDay ? Math.max(0, Number(c.今日次数) || 0) : 0,
    今日尝试: sameDay ? Math.max(0, Number(c.今日尝试) || 0) : 0,
    累计字符: sameDay ? Math.max(0, Number(c.累计字符) || 0) : 0,
    最近耗时ms: Math.max(0, Number(c.最近耗时ms) || 0),
    冲突: Math.max(0, Number(c.冲突) || 0),
    重试: {
      次数: Math.max(0, Number(retry.次数) || 0),
      最大: Math.round(clampNumber(retry.最大, 0, 3, 2)),
      下次: String(retry.下次 || ''),
    },
    审计: audit,
  };
}

function normalizeState(raw) {
  const state = raw && typeof raw === 'object' ? clone(raw) : clone(DEMO_STATE);
  delete state._meta;
  state.version = 1;
  state.宿主 ||= clone(DEMO_STATE.宿主);
  state.系统 ||= clone(DEMO_STATE.系统);
  state.世界 ||= clone(DEMO_STATE.世界);
  state.系统.C1 = normalizeC1(state.系统.C1);
  state.系统.C2 = normalizeC2(state.系统.C2);
  state.系统.C3 = normalizeC3(state.系统.C3);
  state.系统.主题线 ||= {};
  state.系统.主题进度 ||= {};
  state.系统.商店 ||= { 货架: [] };
  state.系统.商店.货架 = Array.isArray(state.系统.商店.货架) ? state.系统.商店.货架 : [];
  state.系统.记录 ||= {};
  state.系统.记录.改造时间线 ||= [];
  state.系统.记录.装备档案 ||= [];
  state.系统.记录.计数 ||= [];
  state.系统.记录.事件 ||= [];
  state.系统.作弊模式 = Boolean(state.系统.作弊模式);
  state.系统.名称 = String(state.系统.名称 || '沙盒终端');
  if (typeof state.系统.主推主题 !== 'string') state.系统.主推主题 = '';
  state.系统.激活主题线 = Array.isArray(state.系统.激活主题线) ? state.系统.激活主题线.filter(Boolean) : [];
  state.系统.投影模式 = normalizeTerminalMode(state.系统.投影模式);
  state.系统.投影自定义描述 = String(state.系统.投影自定义描述 || '');
  state.系统.开启骰子检定 = state.系统.开启骰子检定 !== false;
  state.系统.叙事设置 = isObject(state.系统.叙事设置) ? state.系统.叙事设置 : {};
  if (!['第三人称', '第二人称', '第一人称'].includes(state.系统.叙事设置.人称)) state.系统.叙事设置.人称 = '第三人称';
  if (!['light', 'standard', 'flagship', 'complete'].includes(state.系统.叙事设置.篇幅预设)) state.系统.叙事设置.篇幅预设 = 'standard';
  state.系统.叙事设置.启用四行动美化 = state.系统.叙事设置.启用四行动美化 !== false;
  state.系统.线索簿 = Array.isArray(state.系统.线索簿) ? state.系统.线索簿.map((c, idx) => ({
    id: String(c?.id || `clue-${idx}`),
    标题: String(c?.标题 || '未命名线索'),
    来源: String(c?.来源 || ''),
    地点: String(c?.地点 || ''),
    摘要: String(c?.摘要 || ''),
    相关主题: String(c?.相关主题 || ''),
    状态: ['待探索', '已触发', '已忽略'].includes(c?.状态) ? c.状态 : '待探索',
    记录时间: String(c?.记录时间 || ''),
  })) : [];
  state.系统.过往任务 = Array.isArray(state.系统.过往任务) ? state.系统.过往任务.map((t, idx) => ({
    id: String(t?.id || `past-task-${idx}`),
    编号: String(t?.编号 || ''),
    标题: String(t?.标题 || '未命名任务'),
    类型: String(t?.类型 || '支线'),
    结局: ['已完成', '部分完成', '失败', '放弃'].includes(t?.结局) ? t.结局 : '已完成',
    奖惩摘要: String(t?.奖惩摘要 || ''),
    归档时间: String(t?.归档时间 || ''),
  })) : [];
  state.系统.自动注入物品事实 = Boolean(state.系统.自动注入物品事实);
  state.宿主.种族 = String(state.宿主.种族 || '人类');
  state.宿主.体质细节 = String(state.宿主.体质细节 || '');
  const career = isObject(state.宿主.职业状态) ? state.宿主.职业状态 : {};
  state.宿主.职业状态 = {
    表侧职业: String(career.表侧职业 || state.宿主.身份 || ''),
    里侧职业: String(career.里侧职业 || ''),
    当前锚点状态: ['日常', '执勤', '变身'].includes(career.当前锚点状态) ? career.当前锚点状态 : '日常',
    职业阶段: String(career.职业阶段 || ''),
  };
  state.宿主.魔力 = clampNumber(state.宿主.魔力, 0, 100, 0);
  state.宿主.战力 = isObject(state.宿主.战力) ? {
    基础强度: clampNumber(state.宿主.战力.基础强度, 0, 300, 60),
    爆发充能: clampNumber(state.宿主.战力.爆发充能, 0, 100, 0),
    战斗姿态: String(state.宿主.战力.战斗姿态 || '非战斗'),
  } : { 基础强度: 60, 爆发充能: 0, 战斗姿态: '非战斗' };
  state.宿主.身体 ||= {};
  if (Array.isArray(state.宿主.身体.催眠)) {
    state.宿主.身体.催眠 = state.宿主.身体.催眠.map((h, idx) => ({
      id: String(h?.id || `hyp-${idx}`),
      层级: ['低阶', '中阶', '高阶'].includes(h?.层级) ? h.层级 : '低阶',
      类型: String(h?.类型 || '暗示'),
      媒介: String(h?.媒介 || ''),
      词条名: String(h?.词条名 || h?.类型 || `催眠暗示 #${idx + 1}`),
      激发口令: String(h?.激发口令 || ''),
      强度: clampNumber(h?.强度, 0, 100, 30),
      内容: String(h?.内容 || ''),
      持续: String(h?.持续 || '常驻'),
      解除条件: String(h?.解除条件 || ''),
      描述: String(h?.描述 || ''),
    }));
  } else {
    state.宿主.身体.催眠 = [];
  }
  state.世界.幻想模式 = normalizeFantasyMode(state.世界.幻想模式);
  state.世界.色情值 = clampNumber(state.世界.色情值, 0, 100, 15);
  state.世界.色情值锁定 = state.世界.色情值锁定 !== false;
  state.世界.当前遭遇 = isObject(state.世界.当前遭遇) ? {
    激活: Boolean(state.世界.当前遭遇.激活),
    名称: String(state.世界.当前遭遇.名称 || ''),
    威胁等级: clampNumber(state.世界.当前遭遇.威胁等级, 1, 3, 1),
    敌方韧性: clampNumber(state.世界.当前遭遇.敌方韧性, 0, 100, 100),
    脱困进度: clampNumber(state.世界.当前遭遇.脱困进度, 0, 100, 0),
    核心主题: Array.isArray(state.世界.当前遭遇.核心主题) ? state.世界.当前遭遇.核心主题.map(String) : [],
    备注: String(state.世界.当前遭遇.备注 || ''),
  } : { 激活: false, 名称: '', 威胁等级: 1, 敌方韧性: 100, 脱困进度: 0, 核心主题: [], 备注: '' };
  state.世界.剧情引擎 = isObject(state.世界.剧情引擎) ? {
    当前阶段: String(state.世界.剧情引擎.当前阶段 || '和平日常'),
    锁死当前阶段: Boolean(state.世界.剧情引擎.锁死当前阶段),
    下一阶段预设: String(state.世界.剧情引擎.下一阶段预设 || '自由无干预'),
    节奏备注: String(state.世界.剧情引擎.节奏备注 || ''),
  } : { 当前阶段: '和平日常', 锁死当前阶段: false, 下一阶段预设: '自由无干预', 节奏备注: '' };
  state.系统.接口设置 ||= {
    模式: 'follow_main',
    变量API: { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' },
    生成API: { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' },
  };
  state.系统.接口设置.变量API ||= { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' };
  state.系统.接口设置.生成API ||= { url: '', key: '', model: '', presetMode: 'follow_main', presetName: '' };
  state.宿主.性经验 ||= {};
  if (!Array.isArray(state.宿主.性经验.统计项)) {
    const se = state.宿主.性经验;
    const keys = [
      ['人数', '经历对象数', '人'], ['次数', '总性行为次数', '次'],
      ['高潮次数', '高潮次数', '次'], ['性交次数', '性交次数', '次'],
      ['中出次数', '中出次数', '次'], ['出轨性交次数', '出轨性交次数', '次'],
      ['虫姦次数', '虫姦次数', '次'], ['兽姦次数', '兽姦次数', '次'],
      ['出产次数', '出产次数', '次'], ['堕胎次数', '堕胎次数', '次'],
      ['出产性交次数', '出产性交次数', '次'], ['堕胎性交次数', '堕胎性交次数', '次'],
    ];
    se.统计项 = keys.map(([k, label, unit], i) => ({
      id: `st-auto-${i}`,
      名称: label,
      次数: Number(se[k]) || 0,
      单位: unit,
      说明: '',
    }));
  }
  if (!Array.isArray(state.宿主.性经验.性履历)) {
    const acts = ['接吻', '性交', '后庭', '手交', '口交', '乳交', '足交', '精浴', '颜射', '吞精', '中出', '后庭中出'];
    state.宿主.性经验.性履历 = acts.map((act, i) => ({
      id: `sh-auto-${i}`,
      行为: act,
      第一次: { 地点: '', 对象: '', 部位: '', 描述: '尚无首次记录。' },
      最近: { 地点: '', 对象: '', 部位: '', 描述: '尚无最近记录。' },
    }));
  }
  state.宿主.关系 ||= {};
  state.宿主.关系.人物列表 ||= [];
  state.宿主.关系.性关系对象 ||= [];
  state.宿主.关系.性癖标签 ||= [];
  if (!state.宿主.社交 || typeof state.宿主.社交 !== 'object') {
    const legacyRel = state.宿主.关系 || {};
    const legacyRep = legacyRel.风评 || {};
    state.宿主.社交 = {
      人物列表: arrFrom(legacyRel.人物列表).map((p, idx) => ({
        id: p.id || `npc-legacy-${idx}`,
        人物: p.人物 || '未命名',
        身份: p.身份 || '',
        重要度: p.重要度 || '重要',
        在场: Boolean(p.在场),
        锁定: Boolean(p.锁定),
        好感: Number(p.好感) || 0,
        支配: Number(p.支配) || 0,
        疑虑: Number(p.疑虑) || 0,
        描述: p.描述 || '',
      })),
      风评: {
        表世界: {
          总体评价: legacyRep.社交 || '未记录公众评价。',
          身份标签: state.宿主.身份 || '普通人',
          曝光度: 10,
          维度: {
            职场与学校: legacyRep.在校 || '未记录',
            家庭亲友: legacyRep.家庭 || '未记录',
            公众日常: legacyRep.社交 || '未记录',
          },
        },
        里世界: {
          总体评价: legacyRep.网络 || '尚未在暗网流传。',
          暗面代号: '未传开',
          知名度: 0,
          维度: {
            网络暗面: legacyRep.网络 || '未记录',
            地下圈子: '未记录',
            异种与特殊传闻: '未记录',
          },
        },
        掉马风险: 0,
        关联线索: '',
      },
    };
  }
  state.宿主.社交.人物列表 = (Array.isArray(state.宿主.社交.人物列表) ? state.宿主.社交.人物列表 : []).map((p, idx) => ({
    id: String(p?.id || `npc-${idx}`),
    人物: String(p?.人物 || '未命名'),
    身份: String(p?.身份 || ''),
    种族: String(p?.种族 || '人类'),
    里身份: String(p?.里身份 || ''),
    外貌: String(p?.外貌 || ''),
    性格口癖: String(p?.性格口癖 || ''),
    关系阶段: String(p?.关系阶段 || '初识'),
    重要度: p?.重要度 || '重要',
    在场: Boolean(p?.在场),
    锁定: Boolean(p?.锁定),
    好感: Number(p?.好感) || 0,
    支配: Number(p?.支配) || 0,
    疑虑: Number(p?.疑虑) || 0,
    描述: String(p?.描述 || ''),
    关键事件: Array.isArray(p?.关键事件) ? p.关键事件.map((ev) => ({
      时间: String(ev?.时间 || ''),
      事件: String(ev?.事件 || ''),
      影响: String(ev?.影响 || ''),
    })) : [],
  }));
  state.宿主.社交.风评 ||= { 表世界: { 维度: {} }, 里世界: { 维度: {} }, 掉马风险: 0, 关联线索: '' };
  if (!state.宿主.性癖 || typeof state.宿主.性癖 !== 'object' || !Array.isArray(state.宿主.性癖.列表)) {
    const tags = Array.isArray(state.宿主.关系?.性癖标签) ? state.宿主.关系.性癖标签 : [];
    state.宿主.性癖 = {
      列表: tags.map((name, idx) => ({
        id: `fetish-legacy-${idx}`,
        名称: String(name),
        类别: '未分类',
        等级: 1,
        经验: 20,
        关联行为: [],
        描述: '从旧档案迁移的性癖条目。',
        觉醒癖好: '',
        三态切片: { 日常态: '', 执勤战斗态: '', 亲密态: '' },
      })),
    };
  }
  state.宿主.性癖.列表 = arrFrom(state.宿主.性癖.列表).map((f, idx) => ({
    ...f,
    id: String(f?.id || `fetish-${idx}`),
    觉醒癖好: String(f?.觉醒癖好 || ''),
    三态切片: isObject(f?.三态切片) ? {
      日常态: String(f.三态切片.日常态 || ''),
      执勤战斗态: String(f.三态切片.执勤战斗态 || ''),
      亲密态: String(f.三态切片.亲密态 || ''),
    } : { 日常态: '', 执勤战斗态: '', 亲密态: '' },
  }));
  if (!state.宿主.技能与称号 || typeof state.宿主.技能与称号 !== 'object') {
    const tr = state.宿主.特质 || {};
    state.宿主.技能与称号 = {
      常规技能: arrFrom(tr.常规技能).map((name, idx) => typeof name === 'object' ? name : { id: `sk-${idx}`, 名称: String(name), 等级: 'Lv.1 掌握', 类别: '常规', 描述: '旧档案记录的常规技能。' }),
      色情技能: arrFrom(tr.色情天赋).map((name, idx) => typeof name === 'object' ? name : { id: `esk-${idx}`, 名称: String(name), 等级: 'Lv.1 掌握', 关联: '旧档案天赋', 描述: '旧档案记录的色情天赋。' }),
      称号成就: arrFrom(tr.称号成就).map((name, idx) => typeof name === 'object' ? name : { id: `title-${idx}`, 名称: String(name), 品质: '常规', 佩戴: false, 来源: '历史成就', 效果: '暂无特殊被动效果记录。' }),
    };
  }
  return dedupeState(state);
}
function arrFrom(v) { return Array.isArray(v) ? v : []; }

class Store {
  constructor(chatId = 'default') {
    this.chatId = String(chatId || 'default');
    this.state = null;
    this.listeners = new Set();
    this.snapshots = [];
    this.revision = 0;
    this.loadStatus = 'unloaded';
    this.corruptRaw = '';
    this.lastSaveError = '';
    this.lastMigrationDigest = '';
  }

  key() {
    return `${KEY}${this.chatId}`;
  }

  load() {
    let rawText = null;
    this.corruptRaw = '';
    this.lastSaveError = '';
    try {
      rawText = localStorage.getItem(this.key());
    } catch (error) {
      this.loadStatus = 'unavailable';
      this.lastSaveError = String(error?.message || error || '读取存储失败');
      this.state = normalizeState(clone(DEMO_STATE));
      return this.state;
    }

    if (!rawText) {
      this.loadStatus = 'empty';
      this.revision = 0;
      this.lastMigrationDigest = '';
      this.state = normalizeState(clone(DEMO_STATE));
      this.save();
      return this.state;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
      if (!isObject(parsed)) throw new Error('存档根节点不是对象');
    } catch {
      // Preserve damaged raw text; never overwrite corrupted storage with demo state.
      this.loadStatus = 'corrupt';
      this.corruptRaw = rawText;
      this.revision = 0;
      this.state = normalizeState(clone(DEMO_STATE));
      return this.state;
    }

    const meta = isObject(parsed._meta) ? parsed._meta : {};
    this.revision = Math.max(0, Number(meta.revision) || 0);
    this.lastMigrationDigest = String(meta.lastMigrationDigest || '');
    this.loadStatus = 'ready';
    this.state = normalizeState(parsed);
    return this.state;
  }

  resetCorruptToDemo() {
    this.corruptRaw = '';
    this.loadStatus = 'empty';
    this.state = normalizeState(clone(DEMO_STATE));
    return this.save();
  }

  save() {
    const nextRevision = this.revision + 1;
    const payload = {
      ...this.state,
      _meta: {
        revision: nextRevision,
        lastMigrationDigest: this.lastMigrationDigest || '',
        savedAt: new Date().toISOString(),
      },
    };
    try {
      localStorage.setItem(this.key(), JSON.stringify(payload));
    } catch (error) {
      this.lastSaveError = String(error?.message || error || '持久化写入失败');
      console.warn('[HQ] store save failed', error);
      return { ok: false, revision: this.revision, error: this.lastSaveError };
    }
    this.revision = nextRevision;
    this.loadStatus = 'ready';
    this.lastSaveError = '';
    this.emit();
    return { ok: true, revision: this.revision, error: '' };
  }

  emit() {
    for (const fn of this.listeners) {
      try { fn(this.state); } catch {}
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  snapshot() {
    this.snapshots.push(clone(this.state));
    if (this.snapshots.length > 10) this.snapshots.shift();
  }

  undo() {
    const last = this.snapshots.pop();
    if (!last) return false;
    const prev = this.state;
    this.state = last;
    const saved = this.save();
    if (!saved.ok) {
      this.state = prev;
      this.snapshots.push(last);
      return false;
    }
    return true;
  }

  reset() {
    const prev = this.state;
    this.snapshot();
    this.state = normalizeState(clone(DEMO_STATE));
    this.lastMigrationDigest = '';
    const saved = this.save();
    if (!saved.ok) {
      this.state = prev;
      this.snapshots.pop();
    }
    return saved;
  }

  exportJSON() {
    return JSON.stringify({
      chatId: this.chatId,
      revision: this.revision,
      exportedAt: new Date().toISOString(),
      state: this.state,
    }, null, 2);
  }

  importJSON(text) {
    const parsed = JSON.parse(String(text || ''));
    const next = parsed?.state && typeof parsed.state === 'object' ? parsed.state : parsed;
    const prev = this.state;
    this.snapshot();
    this.state = normalizeState(next);
    const saved = this.save();
    if (!saved.ok) {
      this.state = prev;
      this.snapshots.pop();
      return false;
    }
    return true;
  }

  applyOps(ops, { snapshot = true } = {}) {
    if (!Array.isArray(ops) || !ops.length) return { applied: 0, rejected: [], ok: true };
    if (ops.length > 40) {
      return { ok: false, applied: 0, rejected: [{ path: '*', reason: '单批操作超过 40 条上限，已整批拒绝' }] };
    }

    const working = clone(this.state);
    const rejected = [];
    for (const op of ops) {
      try {
        const path = String(op?.path || '').trim();
        if (!/^\/(宿主|系统|世界)(\/|$)/.test(path)) {
          rejected.push({ path, reason: '路径不在白名单' });
          continue;
        }
        if (/^\/(宿主|系统|世界)\/?$/.test(path)) {
          rejected.push({ path, reason: '禁止整体替换顶层状态容器，请改写具体叶字段' });
          continue;
        }
        if (/^\/系统\/(C1|C2|C3|投影模式|投影自定义描述|作弊模式|接口设置|自动注入物品事实|叙事设置|开启骰子检定)(\/|$)/.test(path)) {
          rejected.push({ path, reason: '控制与接口配置字段不可由侧车模型改写' });
          continue;
        }
        if (/^\/世界\/(幻想模式|色情值锁定)(\/|$)/.test(path)) {
          rejected.push({ path, reason: '世界观核心设定仅由玩家控制，不可由侧车改写' });
          continue;
        }
        if (working?.世界?.色情值锁定 !== false && /^\/世界\/色情值(\/|$)/.test(path)) {
          rejected.push({ path, reason: '世界色情值已锁定，禁止侧车擅自修改' });
          continue;
        }
        if (working?.世界?.剧情引擎?.锁死当前阶段 && /^\/世界\/剧情引擎(\/|$)/.test(path)) {
          rejected.push({ path, reason: '剧情阶段锁已开启，禁止擅自改写剧情阶段' });
          continue;
        }
        const current = getPath(working, path);
        switch (op.op) {
          case 'replace':
          case 'set':
            if (!setPath(working, path, clone(op.value))) throw new Error('无法写入路径');
            break;
          case 'delta': {
            const delta = Number(op.value);
            if (!Number.isFinite(delta)) throw new Error('delta 数值无效');
            const base = Number(current) || 0;
            if (!setPath(working, path, base + delta)) throw new Error('无法写入路径');
            break;
          }
          case 'add': {
            if (Array.isArray(current)) {
              current.push(clone(op.value));
            } else if (path.endsWith('/-')) {
              const parentPath = path.slice(0, -2);
              const parent = getPath(working, parentPath);
              if (!Array.isArray(parent)) throw new Error('目标不是数组');
              parent.push(clone(op.value));
            } else {
              throw new Error('add 目标不是数组');
            }
            break;
          }
          case 'remove': {
            if (Array.isArray(current)) {
              const value = op.value;
              const index = typeof value === 'number'
                ? value
                : current.findIndex((item) => JSON.stringify(item) === JSON.stringify(value));
              if (index >= 0) current.splice(index, 1);
            } else if (isObject(current) && op.key) {
              delete current[op.key];
            } else {
              throw new Error('remove 目标不支持');
            }
            break;
          }
          default:
            throw new Error(`未知操作 ${op.op}`);
        }
      } catch (error) {
        rejected.push({ path: op?.path, reason: String(error.message || error) });
      }
    }

    // All-or-nothing transaction: any invalid op rolls back the whole batch.
    if (rejected.length > 0) {
      return { ok: false, applied: 0, rejected };
    }

    const prevState = this.state;
    if (snapshot) this.snapshot();
    this.state = dedupeState(working);
    const saved = this.save();
    if (!saved.ok) {
      this.state = prevState;
      if (snapshot) this.snapshots.pop();
      return { ok: false, applied: 0, rejected: [{ path: '*', reason: saved.error }], error: saved.error };
    }
    return { ok: true, applied: ops.length, rejected: [], revision: saved.revision };
  }
}

return { Store, normalizeState, dedupeState, getPath, setPath };
})();

// ---- lib/sidecar.js ----
const { buildFactBlock, buildSidecarPrompt, parseCandidates, parseOps, validateOps, validateCandidates, runSidecar } = (() => {


const MAX_FACT_CHARS = 2400;
const MAX_MESSAGE_CHARS = 4200;

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function themeSummary(state) {
  const active = new Set(state.系统?.激活主题线 || []);
  const lines = [];
  for (const [id, meta] of Object.entries(state.系统?.主题线 || {})) {
    const progress = state.系统?.主题进度?.[id] || {};
    lines.push(`${id}｜${meta.状态 || '暂停'}｜${meta.阶段 || ''}｜${meta.主进度标签 || '进度'} ${progress.主进度 ?? meta.主进度 ?? 0}${active.has(id) ? '｜激活' : ''}`);
  }
  return lines.join('\n');
}

function recordSummary(state) {
  const timeline = (state.系统?.记录?.改造时间线 || []).slice(-4).map((t) => `${t.时间 || ''} ${t.部位 || ''} ${t.改造 || ''} ${t.状态 || ''}`);
  const equip = (state.系统?.记录?.装备档案 || []).slice(-6).map((e) => `${e.名称 || ''}｜${e.状态 || ''}`);
  return `改造:\n${timeline.join('\n') || '无'}\n装备:\n${equip.join('\n') || '无'}`;
}

function buildFactBlock(state) {
  const host = state.宿主 || {};
  const world = state.世界 || {};
  const body = host.身体 || {};
  const data = body.身体数据 || {};
  const cloth = host.衣饰 || {};
  const social = host.社交 || {};
  const rep = social.风评 || {};
  const npcs = social.人物列表 || host.关系?.人物列表 || [];
  const people = npcs.slice(0, 8).map((p) => `${p.人物 || '?'}(${p.重要度 || '重要'}${p.在场 ? '/在场' : '/不在场'}/好感${p.好感 ?? '?'}${p.锁定 ? '/锁定' : ''})`).join('；');
  const fetishes = (host.性癖?.列表 || []).slice(0, 8).map((f) => `${f.名称}Lv${f.等级 ?? 0}(exp${f.经验 ?? 0})`).join('、');
  const species = (host.性经验?.关系物种 || []).map((s) => `${s.类别}×${s.次数 ?? 0}`).join('；');
  const parts = Object.entries(body.部位 || {}).map(([name, p]) => `${name}${p?.开发度 ?? p?.闭合度 ?? '?'}`).join('、');
  const u = body.子宫 || {};
  const power = host.战力 || {};
  const career = host.职业状态 || {};
  const enc = world.当前遭遇 || {};
  const stageEng = world.剧情引擎 || {};
  const hypnos = (body.催眠 || []).slice(0, 6).map((h) => `${h.词条名 || h.类型 || '暗示'}(${h.层级 || '低阶'}/强度${h.强度 ?? 0})`).join('、');
  const pendingClues = (state.系统?.线索簿 || []).filter((c) => c.状态 === '待探索').slice(0, 6).map((c) => c.标题).join('、');
  const text = [
    `时间 ${world.时间 || '?'}｜地点 ${world.地点 || '?'}｜环境 ${world.环境 || '?'}｜世界观 幻想:${world.幻想模式 || '关闭'}/色情值${world.色情值 ?? 15}${world.色情值锁定 !== false ? '(锁定)' : '(可演化)'}｜剧情阶段 ${stageEng.当前阶段 || '和平日常'}${stageEng.锁死当前阶段 ? '(已锁死)' : ''}`,
    `终端 ${state.系统?.名称 || '沙盒终端'}（${state.系统?.投影模式 || '纯终端'}）｜宿主 ${host.姓名 || '?'}｜${host.性别 || '?'}｜${host.种族 || '人类'}｜${host.年龄 || '?'}岁｜Lv.${host.等级 ?? '?'}｜积分 ${host.积分 ?? '?'}｜锚点:${career.当前锚点状态 || '日常'}`,
    `状态 体力${host.体力 ?? '?'}/魔力${host.魔力 ?? 0}/精神${host.精神 ?? '?'}｜战力 ${power.基础强度 ?? 60}(${power.战斗姿态 || '非战斗'})`,
    `性格 善恶${host.性格?.善恶值 ?? '?'}/淫乱${host.性格?.淫乱度 ?? '?'}/堕落${host.性格?.堕落度 ?? '?'}`,
    `身体 ${data.基础?.身高 || data.身高 || '?'}cm/${data.基础?.体重 || data.体重 || '?'}kg/${data.罩杯 || '?'}｜部位 ${parts || '无'}｜子宫 ${u.阶段 || '未孕'} ${u.当前内容量 ?? 0}/${u.容量 ?? 500}ml`,
    `催眠 ${hypnos || '无'}｜待探索线索 ${pendingClues || '无'}`,
    enc.激活 ? `当前遭遇 ${enc.名称 || '未命名'}(Lv.${enc.威胁等级 ?? 1}/韧性${enc.敌方韧性 ?? 100}/脱困${enc.脱困进度 ?? 0}%)` : '',
    `衣饰 ${JSON.stringify(cloth.服装 || {})}｜玩具 ${JSON.stringify(cloth.玩具 || {})}`,
    `社交在场与人物 ${people || '无'}`,
    `风评 表[${rep.表世界?.身份标签 || '普通'}]曝光${rep.表世界?.曝光度 ?? 0}｜里[${rep.里世界?.暗面代号 || '无'}]名${rep.里世界?.知名度 ?? 0}｜掉马${rep.掉马风险 ?? 0}`,
    `性癖 ${fetishes || '无'}｜关系物种 ${species || '无'}`,
    `主题\n${themeSummary(state)}`,
    `记录\n${recordSummary(state)}`,
    `主线 ${state.系统?.主线任务?.编号 || ''} ${state.系统?.主线任务?.标题 || ''}`,
  ].filter(Boolean);
  return clip(text.join('\n'), MAX_FACT_CHARS);
}

function buildSidecarPrompt(state, messages, { mode = 'manual', turn = 0 } = {}) {
  const facts = buildFactBlock(state);
  const recent = (messages || [])
    .filter((m) => m && !m.is_system && m.mes)
    .slice(-6)
    .map((m) => {
      const who = m.is_user ? '用户' : (m.name || '角色');
      return `${who}: ${clip(m.mes, 700)}`;
    })
    .join('\n');
  const recentClipped = clip(recent, MAX_MESSAGE_CHARS);
  return [
    '你是角色卡的“语义状态记录员”，只负责把最近对话中已明确发生且有原文依据的变化写成 JSON 候选数组。',
    '不要写正文，不要编造未发生的剧情；没有变化就返回 []。',
    '每条候选对象建议包含：{ "op": "replace|set|delta|add|remove", "path": "/宿主|系统|世界/...", "value": ..., "confidence": 0.0~1.0, "evidence": "20字内原文依据" }。',
    '性格三轴校准：纯爱伴侣间的热情索求、高频亲密与高潮只升 /宿主/性格/淫乱度，严禁误加 堕落度；仅发生背德、羞耻破防、露出/公用/异种顺从时才提升 /宿主/性格/堕落度。',
    '防路人膨胀原则：仅收录会长期反复出场的关键人物进 /宿主/社交/人物列表（可附带 种族/里身份/外貌/性格口癖/关系阶段 与 关键事件），单次路人、一次性敌人或群演严禁入表；不得覆盖已标记 锁定=true 的人物。',
    '多规则联动捕获：1) 战斗/受制/自控交锋同步更新 /宿主/体力、/宿主/魔力、/宿主/战力、/宿主/职业状态/当前锚点状态 与 /世界/当前遭遇；2) 三阶催眠写入 /宿主/身体/催眠（含 层级[低阶/中阶/高阶]、媒介、词条名、激发口令、持续、解除条件），注意“泌乳诱导”属生理机制严禁归入催眠；3) 跨物种出轨、出产性交、堕胎性交需联动累加 /宿主/性经验 对应字段（出轨性交次数/出产次数/堕胎次数/出产性交次数/堕胎性交次数）、子宫与掉马风险；4) 性癖首次升至 Lv.3 时，总结一句 25–45 字日常条件反射习惯写入该性癖的 觉醒癖好 与 三态切片；5) 正文新出现的未探索传闻/支线钩子写入 /系统/线索簿，新触发 DLC 路线（如 magical_girl/dragon_wife）可动态注册到 /系统/主题线 与 /系统/激活主题线。',
    '世界风气与保护约束：物种大类仅限 人形生物/动物/虫类/触手/魔物；若 /世界/色情值锁定=false，仅在大范围社会传播事件后可提议 +1~+5 修改 /世界/色情值；禁止改写积分、作弊模式、幻想模式、色情值锁定、投影模式、叙事设置、开启骰子检定、C1/C2/C3 或接口设置；若剧情阶段锁开启，严禁改动 /世界/剧情引擎。',
    '输出纯 JSON 数组，不要 markdown 代码围栏，不要解释。',
    mode === 'auto'
      ? '自动补记：只提取最新一轮角色回复中新增的可验证变化，勿重复旧回合累计。'
      : '手动补记：可核对最近数轮遗漏变化，勿重复已有事件。',
    `模式：${mode}；回合：${turn}`,
    '【当前状态摘要】',
    facts,
    '【最近对话】',
    recentClipped || '(无)',
    '【输出 JSON 数组】',
  ].join('\n');
}

function parseCandidates(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, candidates: [], parseError: '', rawFormat: 'empty' };
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  if (!body) return { ok: false, candidates: [], parseError: '模型返回空代码块，无法解析候选 JSON', rawFormat: 'invalid' };
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) return { ok: true, candidates: parsed, parseError: '', rawFormat: 'json' };
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.ops)) return { ok: true, candidates: parsed.ops, parseError: '', rawFormat: 'json' };
      if (Array.isArray(parsed.candidates)) return { ok: true, candidates: parsed.candidates, parseError: '', rawFormat: 'json' };
      if (parsed.op && parsed.path) return { ok: true, candidates: [parsed], parseError: '', rawFormat: 'json' };
    }
    return { ok: false, candidates: [], parseError: 'JSON 根节点不是数组或候选对象', rawFormat: 'invalid' };
  } catch (err) {
    // Fallback extract [...] ONLY if raw text actually contains a valid JSON array literal
    const aStart = body.indexOf('[');
    const aEnd = body.lastIndexOf(']');
    if (aStart >= 0 && aEnd > aStart) {
      try {
        const sub = JSON.parse(body.slice(aStart, aEnd + 1));
        if (Array.isArray(sub)) return { ok: true, candidates: sub, parseError: '', rawFormat: 'extracted-array' };
      } catch {}
    }
    return { ok: false, candidates: [], parseError: `候选 JSON 解析失败：${err.message}`, rawFormat: 'invalid' };
  }
}

function parseOps(text) {
  const res = parseCandidates(text);
  return res.ok ? res.candidates : [];
}

const BLOCKED_PATHS = [
  /^\/(宿主|系统|世界)\/?$/,
  /^\/系统\/(C1|C2|C3|投影模式|投影自定义描述|作弊模式|接口设置|自动注入物品事实|叙事设置|开启骰子检定)(\/|$)/,
  /^\/世界\/(幻想模式|色情值锁定)(\/|$)/,
];

function safeValue(value, depth = 0) {
  if (depth > 4) return false;
  if (value == null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= 4000;
  if (Array.isArray(value)) return value.length <= 80 && value.every((item) => safeValue(item, depth + 1));
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return keys.length <= 60 && keys.every((key) => key.length <= 80 && safeValue(value[key], depth + 1));
  }
  return false;
}

function opRejectionReason(op, currentState = null) {
  const path = String(op?.path || '');
  if (!/^\/(宿主|系统|世界)(\/|$)/.test(path)) return '路径不在白名单';
  if (path.length > 180 || path.includes('..') || path.includes('__proto__') || path.includes('constructor')) return '路径不安全';
  if (BLOCKED_PATHS.some((re) => re.test(path))) return '受保护容器或控制字段不可由模型改写';
  if (currentState?.世界?.剧情引擎?.锁死当前阶段 && /^\/世界\/剧情引擎(\/|$)/.test(path)) {
    return '剧情阶段锁已开启，禁止侧车擅自修改剧情阶段';
  }
  if (currentState?.世界?.色情值锁定 !== false && /^\/世界\/色情值(\/|$)/.test(path)) {
    return '世界色情值已锁定，禁止侧车擅自修改';
  }
  if (!['replace', 'set', 'delta', 'add', 'remove'].includes(op?.op)) return '操作不支持';
  if (op.op === 'delta' && (!Number.isFinite(Number(op.value)) || Math.abs(Number(op.value)) > 100000)) return 'delta 不是安全数字';
  if ((op.op === 'replace' || op.op === 'set' || op.op === 'add') && !safeValue(op.value)) return 'value 过大或类型不安全';
  if (op.op === 'remove' && !safeValue(op.value) && !safeValue(op.key)) return 'remove 参数不安全';
  return '';
}

function validateOps(ops, currentState = null) {
  const list = Array.isArray(ops) ? ops : [];
  const valid = [];
  const rejected = [];
  if (list.length > 40) {
    for (let i = 40; i < list.length; i += 1) {
      rejected.push({ path: String(list[i]?.path || '*'), reason: '超出单批 40 条上限' });
    }
  }
  for (const op of list.slice(0, 40)) {
    const path = String(op?.path || '');
    const reason = opRejectionReason(op, currentState);
    if (reason) rejected.push({ path, reason });
    else valid.push(op);
  }
  return { valid, rejected };
}

function validateCandidates(candidates, { minConfidence = 0.65, blockCurrency = true, currentState = null } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const ready = [];
  const needsReview = [];
  const rejected = [];

  if (list.length > 40) {
    for (let i = 40; i < list.length; i += 1) {
      rejected.push({ path: String(list[i]?.path || '*'), reason: '超出单批 40 条操作上限' });
    }
  }

  for (const raw of list.slice(0, 40)) {
    const path = String(raw?.path || '');
    let reason = opRejectionReason(raw, currentState);
    if (!reason && blockCurrency && /^\/(系统|宿主)\/积分$/.test(path)) {
      reason = '货币积分需由系统任务/商店规则结算，侧车候选不得直接改分';
    }
    if (reason) {
      rejected.push({ path, reason, raw });
      continue;
    }
    const hasConf = raw?.confidence !== undefined && raw?.confidence !== null;
    const conf = hasConf ? Number(raw.confidence) : 0.85;
    const evidence = String(raw?.evidence || '').trim();
    const cleanOp = {
      op: raw.op,
      path,
      value: raw.value,
      ...(raw.key !== undefined ? { key: raw.key } : {}),
    };
    const candidateItem = {
      ...cleanOp,
      confidence: Number.isFinite(conf) ? conf : 0,
      evidence,
      reviewReason: '',
    };
    if (!Number.isFinite(conf) || conf < minConfidence) {
      candidateItem.reviewReason = `置信度偏低 (${Number.isFinite(conf) ? conf.toFixed(2) : '?' } < ${minConfidence})`;
      needsReview.push(candidateItem);
    } else if (!evidence && raw?.confidence !== undefined) {
      candidateItem.reviewReason = '缺少原文依据 evidence';
      needsReview.push(candidateItem);
    } else {
      ready.push(candidateItem);
    }
  }

  return { ready, needsReview, rejected };
}

async function runSidecar({
  host,
  store,
  mode = 'manual',
  baseRevision = null,
  apiSettings = null,
  candidateMode = false,
  signal = null,
  fetchImpl = null,
} = {}) {
  if (!host || !store) throw new Error('sidecar 缺少 host/store');
  if (host.isGenerating?.()) throw new Error('正文正在生成，稍后再同步');
  const messages = host.messages?.() || [];
  const turn = messages.length;
  const prompt = buildSidecarPrompt(store.state, messages, { mode, turn });
  const routed = await callRoutedLLM({
    host,
    apiSettings: apiSettings || store.state?.系统?.接口设置,
    taskKind: 'variable',
    prompt,
    systemPrompt: '你是严谨的结构化状态抽取器，仅输出 JSON，不续写剧情。',
    responseLength: 1400,
    timeout: 90000,
    signal,
    fetchImpl,
  });

  const raw = routed.text;
  const telemetry = routed.telemetry;
  const parsed = parseCandidates(raw);

  if (!parsed.ok) {
    return {
      applied: 0,
      rejected: [],
      needsReview: [],
      parseError: parsed.parseError,
      raw,
      empty: false,
      telemetry,
      ops: [],
    };
  }

  if (baseRevision != null && Number(store.revision) !== Number(baseRevision)) {
    return {
      applied: 0,
      rejected: [{ path: '*', reason: '补记期间状态已被其他操作改写，已放弃本次补丁' }],
      needsReview: [],
      raw,
      empty: false,
      conflict: true,
      telemetry,
      ops: parsed.candidates,
    };
  }

  if (candidateMode) {
    const checked = validateCandidates(parsed.candidates, { currentState: store.state });
    const applyList = checked.ready.map(({ op, path, value, key }) => ({
      op,
      path,
      value,
      ...(key !== undefined ? { key } : {}),
    }));
    if (!applyList.length) {
      return {
        applied: 0,
        rejected: checked.rejected,
        needsReview: checked.needsReview,
        raw,
        empty: parsed.candidates.length === 0,
        telemetry,
        ops: [],
      };
    }
    const result = store.applyOps(applyList);
    return {
      ...result,
      rejected: [...checked.rejected, ...(result.rejected || [])],
      needsReview: checked.needsReview,
      raw,
      empty: false,
      telemetry,
      ops: applyList,
    };
  }

  const checked = validateOps(parsed.candidates, store.state);
  if (!checked.valid.length) {
    return {
      applied: 0,
      rejected: checked.rejected,
      needsReview: [],
      raw,
      empty: true,
      telemetry,
      ops: [],
    };
  }
  const result = store.applyOps(checked.valid);
  return {
    ...result,
    rejected: [...checked.rejected, ...(result.rejected || [])],
    needsReview: [],
    raw,
    telemetry,
    ops: checked.valid,
  };
}

return { buildFactBlock, buildSidecarPrompt, parseCandidates, parseOps, validateOps, validateCandidates, runSidecar };
})();

// ---- lib/c2.js ----
const { applyStateToCard, applyViewToPlugin, diffViews, extractView, normalizeCardEnvelope, pluginView, statHash, viewHash } = (() => {
// C2：插件状态与卡内 MVU 的窄桥。
// 只同步双方都明确存在的字段；不复制整份 schema，也不碰 C1/C3 控制项。
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));

function getPath(root, path) {
  const parts = String(path || '').replace(/^\/+/, '').split(/[./]/).filter(Boolean);
  let node = root;
  for (const part of parts) {
    if (node == null) return undefined;
    node = node[part];
  }
  return node;
}

function setPath(root, path, value) {
  const parts = String(path || '').replace(/^\/+/, '').split(/[./]/).filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((part) => part === '__proto__' || part === 'prototype' || part === 'constructor')) return false;
  let node = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isObject(node[part]) && !Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  return true;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashText(text) {
  let hash = 2166136261;
  const source = String(text ?? '');
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const fields = [];
function field(card, plugin, kind = 'text', label = '') {
  fields.push({ card, plugin, kind, label: label || card });
}

field('宿主.姓名', '宿主.姓名', 'text');
field('宿主.性别', '宿主.性别', 'text');
field('宿主.年龄', '宿主.年龄', 'number');
field('宿主.身份', '宿主.身份', 'text');
field('宿主.外貌', '宿主.外貌', 'text');
field('宿主.内心', '宿主.内心', 'text');
field('宿主.性癖', '宿主.性癖', 'text');
field('宿主.体力', '宿主.体力', 'number');
field('宿主.精神', '宿主.精神', 'number');

for (const key of ['善恶值', '淫乱度', '堕落度']) {
  field(`宿主.性格.${key}`, `宿主.性格.${key}`, 'number', `性格 · ${key}`);
}
for (const key of ['善恶描述', '淫乱描述', '堕落描述', '综合描述']) {
  field(`宿主.性格.${key}`, `宿主.性格.${key}`, 'text', `性格 · ${key}`);
}

for (const key of ['身高', '体重', '胸围', '腰围', '臀围', '腹围']) {
  field(`宿主.身体.身体数据.${key}`, `宿主.身体.身体数据.${key}`, 'bodyNumber', `身体 · ${key}`);
}
for (const key of ['罩杯', '体型', '性器官', '腹部', '描述']) {
  field(`宿主.身体.身体数据.${key}`, `宿主.身体.身体数据.${key}`, 'text', `身体 · ${key}`);
}
field('宿主.身体.敏感度', '宿主.身体.敏感度', 'number', '身体 · 敏感度');

for (const part of ['口穴', '小穴', '菊穴', '阴蒂', '尿道', '乳头']) {
  field(`宿主.身体.部位.${part}.开发度`, `宿主.身体.部位.${part}.开发度`, 'number', `${part} · 开发度`);
  field(`宿主.身体.部位.${part}.描述`, `宿主.身体.部位.${part}.描述`, 'text', `${part} · 描述`);
  field(`宿主.身体.部位.${part}.标签`, `宿主.身体.部位.${part}.标签`, 'array', `${part} · 标签`);
}

field('宿主.身体.子宫.开发度', '宿主.身体.子宫.开发度', 'number', '子宫 · 开发度');
field('宿主.身体.子宫.描述', '宿主.身体.子宫.描述', 'text', '子宫 · 描述');
field('宿主.身体.子宫.标签', '宿主.身体.子宫.标签', 'array', '子宫 · 标签');
field('宿主.身体.体液.子宫.当前', '宿主.身体.子宫.当前内容量', 'number', '子宫 · 当前内容量');
field('宿主.身体.体液.子宫.上限', '宿主.身体.子宫.容量', 'number', '子宫 · 容量');
field('宿主.身体.体液.子宫.单位', '宿主.身体.子宫.容量单位', 'text', '子宫 · 容量单位');
field('宿主.身体.体液.子宫.描述', '宿主.身体.子宫.液体描述', 'text', '子宫 · 液体描述');

for (const fluid of ['奶水', '膀胱', '肠道']) {
  for (const key of ['当前', '上限']) {
    field(`宿主.身体.体液.${fluid}.${key}`, `宿主.身体.体液.${fluid}.${key}`, 'number', `${fluid} · ${key}`);
  }
  for (const key of ['单位', '描述']) {
    field(`宿主.身体.体液.${fluid}.${key}`, `宿主.身体.体液.${fluid}.${key}`, 'text', `${fluid} · ${key}`);
  }
}

for (const key of ['时间', '地点', '环境']) {
  field(`世界.${key}`, `世界.${key}`, 'text', `世界 · ${key}`);
}
field('系统.积分', '宿主.积分', 'number', '系统 · 积分');
field('系统.等级', '宿主.等级', 'number', '系统 · 等级');
field('系统.主推主题', '系统.主推主题', 'text', '系统 · 主推主题');

for (const id of ['bnwo_queen', 'insect_wife', 'monster_rbq', 'dog_wife', 'horse_wife']) {
  for (const key of ['主进度', '副进度', '服从度']) {
    field(`系统.主题进度.${id}.${key}`, `系统.主题进度.${id}.${key}`, 'number', `${id} · ${key}`);
  }
  field(`系统.主题线.${id}.状态`, `系统.主题线.${id}.状态`, 'text', `${id} · 状态`);
}

const C2_FIELDS = fields;

function meaningful(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') {
    const text = value.trim();
    return text !== '' && text !== '未记录' && text !== '未设定' && text !== '未设置';
  }
  return true;
}

function coerce(value, kind, target) {
  if (kind === 'text') return String(value).trim();
  if (kind === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  if (kind === 'bodyNumber') {
    const n = Number.parseFloat(String(value).replace(/[^\d.+-]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  if (kind === 'array') return Array.isArray(value) ? value.slice() : undefined;
  return value;
}

function extractView(root) {
  const view = {};
  for (const item of C2_FIELDS) {
    const raw = getPath(root, item.card);
    if (!meaningful(raw)) continue;
    const value = coerce(raw, item.kind, 'card');
    if (value !== undefined) view[item.card] = value;
  }
  return view;
}

function pluginView(state) {
  const view = {};
  for (const item of C2_FIELDS) {
    const raw = getPath(state, item.plugin);
    if (!meaningful(raw)) continue;
    const value = coerce(raw, item.kind, 'plugin');
    if (value !== undefined) view[item.card] = value;
  }
  return view;
}

function viewHash(view) {
  return hashText(stableStringify(view));
}

function statHash(stat) {
  return hashText(stableStringify(stat));
}

function diffViews(left, right) {
  const rows = [];
  const keys = new Set(Object.keys(left || {}).filter((key) => key in (right || {})));
  for (const key of keys) {
    const a = left?.[key];
    const b = right?.[key];
    if (stableStringify(a) === stableStringify(b)) continue;
    const item = C2_FIELDS.find((x) => x.card === key);
    rows.push({ path: key, label: item?.label || key, card: a, plugin: b });
  }
  return { count: rows.length, rows };
}

function applyViewToPlugin(state, view) {
  let changed = 0;
  for (const item of C2_FIELDS) {
    if (!(item.card in (view || {}))) continue;
    const value = coerce(view[item.card], item.kind, 'plugin');
    if (value === undefined) continue;
    if (stableStringify(getPath(state, item.plugin)) === stableStringify(value)) continue;
    if (setPath(state, item.plugin, value)) changed += 1;
  }
  return changed;
}

function applyStateToCard(stat, state) {
  const changed = [];
  for (const item of C2_FIELDS) {
    const raw = getPath(state, item.plugin);
    if (!meaningful(raw)) continue;
    // 卡里没有的字段不新建，避免污染 mvu_zod schema。
    if (getPath(stat, item.card) === undefined) continue;
    let value = coerce(raw, item.kind, 'card');
    if (value === undefined) continue;
    if (item.kind === 'bodyNumber') value = String(value);
    if (stableStringify(getPath(stat, item.card)) === stableStringify(value)) continue;
    if (setPath(stat, item.card, value)) changed.push(item.card);
  }
  return changed;
}

function normalizeCardEnvelope(data) {
  if (!isObject(data)) throw new Error('MVU 没有返回可读对象');
  const envelope = clone(data);
  const stat = isObject(envelope.stat_data) ? envelope.stat_data : envelope;
  return {
    data: envelope,
    stat,
    writable: isObject(envelope.stat_data),
  };
}

return { applyStateToCard, applyViewToPlugin, diffViews, extractView, normalizeCardEnvelope, pluginView, statHash, viewHash };
})();

// ---- lib/ui/shared.js ----
const { THEME_ORDER, THEME_GROUP, THEME_ACCENT, ICONS, UTERUS_ART, esc, num, obj, arr, listOf, uniqBy, oneDecimal, icon, renderDualIcon, themeMeta, themeDisplayName, launcherThemeId, setCollapsedSections, bar, kv, section, pill, findBagItem, isWorn } = (() => {
const THEME_ORDER = ['bnwo_queen', 'insect_wife', 'monster_rbq', 'dog_wife', 'horse_wife', 'magical_girl', 'dragon_wife', 'pig_wife', 'dark_curse'];

const THEME_GROUP = {
  bnwo_queen: '媚黑',
  insect_wife: '虫妻线',
  monster_rbq: '异种',
  dog_wife: '兽妻线',
  horse_wife: '兽妻线',
  dragon_wife: '兽妻线',
  pig_wife: '兽妻线',
  beast_wife: '兽妻线',
  magical_girl: 'DLC 主题',
  dark_curse: 'DLC 主题',
};

const THEME_ACCENT = {
  bnwo_queen: '#d9b86a',
  insect_wife: '#a8c46a',
  monster_rbq: '#c98a5a',
  dog_wife: '#c9a77a',
  horse_wife: '#b9a58a',
  dragon_wife: '#d87a5a',
  pig_wife: '#d699a8',
  beast_wife: '#c9a77a',
  magical_girl: '#e492c4',
  dark_curse: '#9d7cd6',
};

const UTERUS_ART = 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4NCjwhLS0gR2VuZXJhdG9yOiB2aXNpb25jb3J0ZXggVlRyYWNlciAwLjYuMTIgLS0+DQo8c3ZnIHZlcnNpb249IjEuMSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIiB3aWR0aD0iOTc2IiBoZWlnaHQ9IjY3NCIgdmlld0JveD0iMCAwIDk3NiA2NzQiIHJvbGU9ImltZyI+DQo8cGF0aCBkPSJNMCAwIEMxMS41NzggOS44NDggMjEuMDU0IDIwLjkxOCAzMC4wODIgMzMuMDk0IEM0Mi4xMTcgNDkuMjgyIDU1LjMyNSA2NC42MiA3NiA2OSBDOTguNzc1IDcyLjExOCAxMTkuMTQ4IDY1LjM3MSAxMzcuNDI2IDUxLjc1OCBDMTQ0LjI2OCA0Ni41NCAxNTAuOTIyIDQxLjExOCAxNTcuNDM4IDM1LjUgQzE4Ni42NjIgMTAuMzg4IDIyMC41MjkgLTkuNDI4IDI1OS45MzggLTkuMzc1IEMyNjAuNjE3IC05LjM3NCAyNjEuMjk3IC05LjM3NCAyNjEuOTk3IC05LjM3MyBDMjkyLjE2NCAtOS4yNjMgMzIwLjMzNiAwLjU0MSAzNDIgMjIgQzM2MC4zMjcgNDAuNzUgMzY5LjcyNCA2NC45MDEgMzcxIDkxIEMzNzEuMDI2IDkxLjQzIDM3MS4wMjYgOTEuNDMgMzcxLjE2IDkzLjYwNSBDMzcyLjA3IDEyMS42NDkgMzYxLjMwNCAxNDQuNjQzIDM0Ni40OTYgMTY3LjYyNSBDMzM5LjYyMyAxNzguNTM2IDMzNi40OSAxOTAuMDQ3IDMzOCAyMDMgQzMzOS4zNzggMjA4LjgwNiAzNDEuMzMgMjE0LjY1OSAzNDQgMjIwIEMzNDQuMDQgMjIyLjMzMyAzNDQuMDQzIDIyNC42NjcgMzQ0IDIyNyBDMzQyLjEyNSAyMjcuNjI1IDM0Mi4xMjUgMjI3LjYyNSAzNDAgMjI4IEMzMzkuMzQgMjI3LjM0IDMzOC42OCAyMjYuNjggMzM4IDIyNiBDMzM3LjY3IDIyNy42NSAzMzcuMzQgMjI5LjMgMzM3IDIzMSBDMzM1LjM1IDIzMS4zMyAzMzMuNyAyMzEuNjYgMzMyIDIzMiBDMzMxLjY3IDIzMC42OCAzMzEuMzQgMjI5LjM2IDMzMSAyMjggQzMzMC4zNCAyMjggMzI5LjY4IDIyOCAzMjkgMjI4IEMzMjguNjcgMjI4LjY2IDMyOC4zNCAyMjkuMzIgMzI4IDIzMCBDMzI2LjM1NyAyMzEuMzYyIDMyNC42OTIgMjMyLjY5OSAzMjMgMjM0IEMzMjEuNjggMjMzLjM0IDMyMC4zNiAyMzIuNjggMzE5IDIzMiBDMzE5IDIzMC42OCAzMTkgMjI5LjM2IDMxOSAyMjggQzMxOC4zNCAyMjggMzE3LjY4IDIyOCAzMTcgMjI4IEMzMTYuMzQgMjI5LjY1IDMxNS42OCAyMzEuMyAzMTUgMjMzIEMzMTIuNjg4IDIzMi44NzUgMzEyLjY4OCAyMzIuODc1IDMxMCAyMzIgQzMwOC4xODggMjI4LjkzOCAzMDguMTg4IDIyOC45MzggMzA3IDIyNiBDMzA2LjQyMyAyMjYuNjgxIDMwNS44NDUgMjI3LjM2MSAzMDUuMjUgMjI4LjA2MiBDMzA0LjUwOCAyMjguNzAyIDMwMy43NjUgMjI5LjM0MSAzMDMgMjMwIEMzMDAuNzUgMjI5Ljc1IDMwMC43NSAyMjkuNzUgMjk5IDIyOSBDMjk4LjY3IDIyNy42OCAyOTguMzQgMjI2LjM2IDI5OCAyMjUgQzI5Ni4zNSAyMjUuNjYgMjk0LjcgMjI2LjMyIDI5MyAyMjcgQzI5Mi42NyAyMjUuMzUgMjkyLjM0IDIyMy43IDI5MiAyMjIgQzI4OS4wNjIgMjI0LjUyOSAyODcuNzQ4IDIyNy4zMjUgMjg2LjEyNSAyMzAuODEyIEMyODEuNzQzIDIzOS42OTMgMjc3LjA2MiAyNDQuNjc5IDI2OCAyNDkgQzI2NC43ODkgMjUwLjA4NiAyNjEuNTYyIDI1MS4wMTggMjU4LjI5NyAyNTEuOTI2IEMyNTQuOSAyNTMuMDMzIDI1Mi4wMDcgMjU0LjQ3OSAyNDguODc1IDI1Ni4xODggQzIzOS41ODIgMjYwLjk4NiAyMzIuMzQ1IDI2MC4zODkgMjIyLjQ0OSAyNTcuNzQyIEMyMTguNzQ5IDI1Ni45NDYgMjE1LjM0MiAyNTYuODIgMjExLjU2MiAyNTYuNzUgQzIwNC4xOTQgMjU2LjQgMTk5LjQ3NCAyNTQuMiAxOTMuMTU2IDI1MC43MDcgQzE5MC40NjYgMjQ5LjI1MiAxODguMDM1IDI0OC4yMDQgMTg1LjEyNSAyNDcuMzEyIEMxNzQuMDIzIDI0My44NTkgMTY4LjE1OCAyMzguMzg2IDE2Mi43MTMgMjI4LjExNCBDMTYyLjUzMyAyMjcuNzY1IDE2Mi41MzMgMjI3Ljc2NSAxNjEuNjI1IDIyNiBDMTYxLjI3OSAyMjUuMzM2IDE2MC45MzMgMjI0LjY3MiAxNjAuNTc2IDIyMy45ODcgQzE1OC4yNzEgMjE5LjI4NiAxNTcuNDA4IDIxNS4yMiAxNTcgMjEwIEMxNTYuNDAxIDIwOS44MTUgMTU2LjQwMSAyMDkuODE1IDE1My4zNjcgMjA4Ljg3OSBDMTQ2Ljc2NiAyMDYuNjc0IDE0MC40NjIgMjAzLjc5OCAxMzQuMTI1IDIwMC45MzggQzEzMy40ODIgMjAwLjY0OCAxMzIuODM4IDIwMC4zNTkgMTMyLjE3NSAyMDAuMDYxIEMxMjIuOTg4IDE5NS45MjUgMTE0LjAwMyAxOTEuNTE4IDEwNS4xMzMgMTg2LjczOCBDNjEuMTg3IDE2My4xMTYgNjEuMTg3IDE2My4xMTYgMzkgMTU5IEMzOC43OTIgMTYwLjIxMiAzOC41ODUgMTYxLjQyMyAzOC4zNzEgMTYyLjY3MiBDMzIuMzc2IDE5NS45NjggMTYuOTQzIDIyMy4zMjEgLTIuMjMyIDI1MC42OTYgQy0xNi43ODMgMjcxLjUwOCAtMjguMzM0IDI5Mi4zNTIgLTI0LjQ5MiAzMTguNDQ5IEMtMjIuOTM1IDMyNi4xNTcgLTIwLjc5OSAzMzMuNzYgLTE4LjcxNCAzNDEuMzQxIEMtMTYuNzcyIDM0OC40ODUgLTE1LjgwNyAzNTUuMzk2IC0xNS43NSAzNjIuODEyIEMtMTUuNzI0IDM2NC4xMTggLTE1LjY5OCAzNjUuNDI0IC0xNS42NzIgMzY2Ljc3IEMtMTYuMTQ3IDM3OS44NzYgLTE5LjQzMyAzOTIuNjA2IC0yMy40MTMgNDA1LjAyOCBDLTI0LjE1MSA0MDcuMzMxIC0yNC44NzMgNDA5LjYzOCAtMjUuNTkzIDQxMS45NDYgQy0yNi41OCA0MTUuMTEzIC0yNy41NzIgNDE4LjI3OCAtMjguNTY5IDQyMS40NDEgQy00NC40MzggNDcxLjg4NyAtNTcuMjMxIDUyNS4yNjMgLTU1LjkxIDU3OC41ODYgQy01NS45MDMgNTc4LjkzMiAtNTUuOTAzIDU3OC45MzIgLTU1Ljg2NiA1ODAuNjgzIEMtNTUuODE3IDU4Mi40NDggLTU1LjczMyA1ODQuMjEzIC01NS42NDUgNTg1Ljk3NyBDLTU2LjEwNCA1ODkuODg2IC01Ny41NjYgNTkxLjk0OSAtNjAgNTk1IEMtNjQuMzUxIDU5Ny45IC02Ny44ODcgNTk3LjY3MiAtNzMgNTk3IEMtNzYuNjc4IDU5NS44ODkgLTgwLjIyNSA1OTQuNTk3IC04My44MDEgNTkzLjE5MSBDLTg5Ljk4IDU5MC44OSAtOTUuNzMzIDU5MC44MTcgLTEwMi4yNSA1OTAuODEyIEMtMTAzLjE1NCA1OTAuOCAtMTA0LjA1NyA1OTAuNzg4IC0xMDQuOTg4IDU5MC43NzUgQy0xMTIuMzIxIDU5MC43NiAtMTE4Ljg1NSA1OTEuNTY1IC0xMjUuNTYyIDU5NC42MjUgQy0xMjkuOTA3IDU5Ni4zNjMgLTEzMi4zNDcgNTk2LjUyNSAtMTM3IDU5NiBDLTE0MC4xNTcgNTk0LjIxNSAtMTQxLjU4NCA1OTIuODczIC0xNDMuMTQxIDU4OS42MDUgQy0xNDQuMzkyIDU4NC4zNTYgLTE0NC4wMjQgNTc5LjMwOSAtMTQzLjg3NSA1NzMuOTM4IEMtMTQzLjIzNSA1MjEuODQ0IC0xNTUuMjE3IDQ2OC4yOCAtMTcwLjg1MiA0MTguOTQ1IEMtMTcxLjA5NyA0MTguMTcxIC0xNzEuMzQxIDQxNy4zOTggLTE3MS41OTQgNDE2LjYgQy0xNzIuNzk0IDQxMi44MTMgLTE3NC4wMDQgNDA5LjAzIC0xNzUuMjMxIDQwNS4yNTIgQy0xODIuNTAzIDM4Mi42NzggLTE4Ni4yMzIgMzYwLjAyMyAtMTc5LjUzMSAzMzYuODE2IEMtMTcyLjc1MyAzMTMuMTk2IC0xNzIuOTY5IDI5My43MzYgLTE4NC44OSAyNzEuOTY1IEMtMTg5LjY4NSAyNjMuNDc4IC0xOTUuMjg3IDI1NS41NTYgLTIwMC45MzggMjQ3LjYyNSBDLTIxOS4zNzMgMjIxLjcxOCAtMjM0LjI3MSAxOTMuMDAzIC0yMzggMTYxIEMtMjY3Ljk1MiAxNjMuNDY3IC0yOTYuMjAxIDE4MC4yNzQgLTMyMi40NjEgMTkzLjc3IEMtMzI3LjQ2OSAxOTYuMzI2IC0zMzIuNDk2IDE5OC42NjMgLTMzNy42OTkgMjAwLjc5NyBDLTMzOC44MDUgMjAxLjI2MiAtMzM5LjkxMSAyMDEuNzI3IC0zNDEuMDUgMjAyLjIwNiBDLTM0My4xNjEgMjAzLjA4NCAtMzQ1LjI4NiAyMDMuOTI5IC0zNDcuNDI2IDIwNC43MzQgQy0zNTQuMzY0IDIwNy42NDkgLTM1NC4zNjQgMjA3LjY0OSAtMzU2LjIyNyAyMTEuNjA2IEMtMzU2Ljk2IDIxNC4zOTMgLTM1Ny40ODggMjE3LjE2NiAtMzU4IDIyMCBDLTM1OS42NzIgMjIzLjU3MyAtMzYxLjc4OSAyMjYuNzM3IC0zNjQgMjMwIEMtMzY0LjQ2NCAyMzAuNzM1IC0zNjQuOTI4IDIzMS40NyAtMzY1LjQwNiAyMzIuMjI3IEMtMzY5Ljk3OSAyMzkuMDA5IC0zNzUuODM4IDI0Mi4xMiAtMzgzLjU2MiAyNDQuNDM4IEMtMzg3LjgzNSAyNDUuNzMzIC0zOTAuNzEzIDI0Ny44OTYgLTM5NC4xODQgMjUwLjY0MSBDLTM5OC4zNjYgMjUzLjc3MSAtNDAyLjUxIDI1NC4wNjQgLTQwNy41NjIgMjU0LjM3NSBDLTQxMi4yMTEgMjU0LjY3MyAtNDE2LjA1IDI1NS41NzQgLTQyMC40MzggMjU3LjEyNSBDLTQzMC4wNzEgMjYwLjMwNSAtNDM3Ljg3OCAyNTguOTMyIC00NDcgMjU1IEMtNDQ5LjQ1MyAyNTQuNjY4IC00NTEuOTEzIDI1NC4zODEgLTQ1NC4zNzUgMjU0LjEyNSBDLTQ2NC4xODEgMjUyLjkzNyAtNDY5LjgzNCAyNDkuMzM3IC00NzYuOTU3IDI0Mi43NTQgQy00NzkuMDkzIDI0MC45MiAtNDgxLjI5NiAyMzkuNDgyIC00ODMuNjg4IDIzOCBDLTQ5MS4wMTUgMjMzLjIyIC00OTMuNjk3IDIyNy4yNTggLTQ5NiAyMTkgQy00OTYuMTI0IDIxOS40MDIgLTQ5Ni4xMjQgMjE5LjQwMiAtNDk2Ljc1IDIyMS40MzggQy00OTggMjI0IC00OTggMjI0IC01MDAgMjI0Ljg3NSBDLTUwMiAyMjUgLTUwMiAyMjUgLTUwNCAyMjQgQy01MDQuNjYgMjI1LjY1IC01MDUuMzIgMjI3LjMgLTUwNiAyMjkgQy01MDkuNzM1IDIyOC41MDIgLTUxMS44MTIgMjI4LjEyNSAtNTE1IDIyNiBDLTUxNS4xMjQgMjI2LjQ4NSAtNTE1LjEyNCAyMjYuNDg1IC01MTUuNzUgMjI4LjkzOCBDLTUxNyAyMzIgLTUxNyAyMzIgLTUxOC44NzUgMjMzLjEyNSBDLTUyMSAyMzMgLTUyMSAyMzMgLTUyMy4xMjUgMjMxLjI1IEMtNTI1IDIyOSAtNTI1IDIyOSAtNTI3IDIyNiBDLTUyNy40NzEgMjI2LjQ0NSAtNTI3Ljk0MSAyMjYuODg5IC01MjguNDI2IDIyNy4zNDggQy01MjkuMDQ4IDIyNy45MTQgLTUyOS42NzEgMjI4LjQ3OSAtNTMwLjMxMiAyMjkuMDYyIEMtNTMwLjYyIDIyOS4zNDcgLTUzMC42MiAyMjkuMzQ3IC01MzIuMTc2IDIzMC43ODUgQy01MzIuNzc4IDIzMS4xODYgLTUzMy4zOCAyMzEuNTg3IC01MzQgMjMyIEMtNTM4IDIzMC42NjcgLTUzOC44MzggMjI4LjUwNCAtNTQxIDIyNSBDLTU0MS42NiAyMjUuNjYgLTU0Mi4zMiAyMjYuMzIgLTU0MyAyMjcgQy01NDMuOTkgMjI3IC01NDQuOTggMjI3IC01NDYgMjI3IEMtNTQ3LjkzIDIyMS43NSAtNTQ1LjY3NSAyMTcuNzg2IC01NDMuNjI1IDIxMi45MzggQy01NDIuOTY5IDIxMS4zNDMgLTU0Mi4zMTYgMjA5Ljc0OCAtNTQxLjY2NCAyMDguMTUyIEMtNTQxLjUxNyAyMDcuODAyIC01NDEuNTE3IDIwNy44MDIgLTU0MC43NzIgMjA2LjAyNyBDLTUzNi40MTEgMTk0LjU3NyAtNTM4LjQxMyAxODAuODM2IC01NDMuMTIzIDE2OS44ODEgQy01NDYuMDA0IDE2My43MDIgLTU0OS41NDUgMTU3Ljg2OSAtNTUzIDE1MiBDLTU2Ny45NDEgMTI2LjU3MiAtNTczLjAyMSA5Ny4wMTQgLTU2NS43ODMgNjguMTM5IEMtNTU4LjE5NyA0MC4xODYgLTU0MC4zMzEgMTcuNzUgLTUxNS4zMTIgMy4yNSBDLTQ4Ny4xODkgLTEyLjM1MSAtNDUyLjM0MSAtMTcuMDk4IC00MjEuMjA0IC04LjY0MiBDLTM5My43OTggLTAuNjYyIC0zNzAuNTI4IDE2LjMzMSAtMzQ5Ljg3NSAzNS42MjUgQy0zMzAuNTk5IDUzLjU0NSAtMzEwLjU4IDY2LjczMiAtMjgzLjM5OCA2Ni4yODEgQy0yNzcuMjA4IDY2LjAxMyAtMjcxLjcxNiA2NC4zMjYgLTI2NiA2MiBDLTI2NS4xMyA2MS42NDkgLTI2NC4yNiA2MS4yOTkgLTI2My4zNjMgNjAuOTM4IEMtMjQ4LjY3NCA1NC4yOTYgLTIzOC4zMDcgNDEuNDk4IC0yMjguODE4IDI4LjkxMiBDLTIyNC42NjEgMjMuNDQ4IC0yMjAuMTE4IDE4LjQwNyAtMjE1LjM3OCAxMy40NDUgQy0yMTQuMDI1IDEyLjAyNiAtMjEyLjY4OCAxMC41OTEgLTIxMS4zNTIgOS4xNTYgQy0xNTcuNTg0IC00Ni45NzYgLTU4Ljg2MSAtNDguMzA5IDAgMCBaIE0tNTEyIDQwIEMtNTI0LjUxNyA1NS43MzYgLTUzMC4wMDQgNzEuOTI4IC01MjggOTIgQy01MjUuNiAxMDUuNDc1IC01MTguMTg2IDExNy4xMzggLTUwNyAxMjUgQy01MDQuNDQ3IDEyNi41NDQgLTUwMS44NDEgMTI3Ljk1IC00OTkuMTg4IDEyOS4zMTIgQy00OTguNTYgMTI5LjYzOCAtNDk3LjkzMyAxMjkuOTY0IC00OTcuMjg3IDEzMC4yOTkgQy00ODYuNDE2IDEzNS41ODMgLTQ3NC42MTUgMTM2LjY4NSAtNDYyLjc0IDEzNy44MTYgQy00NjEuNjgzIDEzNy45MjkgLTQ2MC42MjUgMTM4LjA0MSAtNDU5LjUzNSAxMzguMTU2IEMtNDU5LjA2MyAxMzguMjAyIC00NTkuMDYzIDEzOC4yMDIgLTQ1Ni42NzIgMTM4LjQzMiBDLTQ1My42MzQgMTM5LjA3OCAtNDUxLjU2NCAxNDAuMjc3IC00NDkgMTQyIEMtNDQ5LjMzIDE0Mi45OSAtNDQ5LjY2IDE0My45OCAtNDUwIDE0NSBDLTQ0OS41MDUgMTQ1LjMzIC00NDkuNTA1IDE0NS4zMyAtNDQ3IDE0NyBDLTQ0Ni42NyAxNDcuOTkgLTQ0Ni4zNCAxNDguOTggLTQ0NiAxNTAgQy00NDUuNDc1IDE1MC4wNDkgLTQ0NS40NzUgMTUwLjA0OSAtNDQyLjgxNiAxNTAuMjk3IEMtNDMzLjc2MSAxNTEuMjI2IC00MjYuNzM4IDE1Mi44IC00MTguNzMgMTU3LjI2NiBDLTQxMy44MjQgMTU5Ljg5NyAtNDA5LjQ5OCAxNjEuNDI1IC00MDQgMTYyLjQzOCBDLTM5NS4zMjQgMTY0LjEzMSAtMzg5LjIwNyAxNjcuNDggLTM4My4xODggMTczLjkzOCBDLTM3OS4wOTUgMTc4LjMxNCAtMzc0LjQwOCAxODAuNjc2IC0zNjkuMDUxIDE4My4yNjIgQy0zNjYgMTg1IC0zNjYgMTg1IC0zNjMuNjA1IDE4Ny43NyBDLTM2MSAxOTAgLTM2MSAxOTAgLTM1Ny4yNjIgMTkwLjAyNyBDLTM1Mi41NzggMTg5LjA4OSAtMzQ4LjIxMSAxODcuMzkxIC0zNDMuODEyIDE4NS41NjIgQy0zNDIuOTUxIDE4NS4yMDkgLTM0Mi4wOSAxODQuODU2IC0zNDEuMjAyIDE4NC40OTEgQy0zMjQuODg1IDE3Ny43MDIgLTMwOS40NjIgMTcwLjIxMiAtMjk1IDE2MCBDLTI5NC43MDkgMTU5Ljc5NyAtMjk0LjcwOSAxNTkuNzk3IC0yOTMuMjM3IDE1OC43NjcgQy0yNzUuNzUzIDE0Ni4zOTcgLTI1Ni40NDUgMTI3LjkyNSAtMjUyIDEwNiBDLTI1MS42MjkgMTAyLjkzOSAtMjUxLjQ3OSAxMDAuMDQ5IC0yNTIgOTcgQy0yNTYuODEgOTIuNzI1IC0yNjIuNTU1IDkyLjg2IC0yNjguNzAzIDkyLjgyNCBDLTI3MC4yNTggOTIuODAxIC0yNzEuODEzIDkyLjc3NyAtMjczLjM2NyA5Mi43NTIgQy0yNzUuNzg5IDkyLjcxNyAtMjc4LjIxIDkyLjY4OCAtMjgwLjYzMiA5Mi42NzQgQy0yOTUuMDcgOTIuNTc3IC0zMDguOTcgOTEuMTM4IC0zMjEuNzUgODMuODEyIEMtMzIyLjQ1MyA4My40MjQgLTMyMy4xNTcgODMuMDM1IC0zMjMuODgxIDgyLjYzNSBDLTMzNC43NTUgNzYuNDc5IC0zNDMuODc4IDY4LjQ4MyAtMzUzIDYwIEMtMzU1LjYzOSA1Ny42MzMgLTM1OC4zMTYgNTUuMzE1IC0zNjEgNTMgQy0zNjEuOTE5IDUyLjE5IC0zNjIuODM4IDUxLjM4MSAtMzYzLjc4NSA1MC41NDcgQy0zOTAuMTU3IDI3LjUzOCAtNDE5Ljk0NyAxMS4yMDIgLTQ1NS45MjEgMTIuODU2IEMtNDc3LjAwNiAxNC4zMTMgLTQ5Ny42MSAyNC42NDMgLTUxMiA0MCBaIE0xNjYuMjM0IDU1LjkyNCBDMTQzLjI5NSA3NC44IDExNy41OSA5NS43OTEgODYuNDc3IDk2LjIxMSBDODUuMDI5IDk2LjIzOSA4My41ODEgOTYuMjY4IDgyLjEzMyA5Ni4yOTcgQzc5Ljg4IDk2LjMzOCA3Ny42MjcgOTYuMzc1IDc1LjM3MyA5Ni40MDEgQzU5Ljg5NiA5Ni41OTggNTkuODk2IDk2LjU5OCA1MyAxMDAgQzUzLjgwNSAxMjAuODI0IDY5LjQ1NyAxMzkuMzczIDg0LjA0NyAxNTMuMjgxIEMxMDEuNzk4IDE2OC45MDIgMTIzLjI3IDE3OS45NCAxNDUuNDM4IDE4Ny44NzUgQzE0Ni4yNjYgMTg4LjE3NCAxNDcuMDk1IDE4OC40NzMgMTQ3Ljk0OSAxODguNzgxIEMxNTIuOTgyIDE5MC41MTkgMTU3LjY2NSAxOTEuNzM0IDE2MyAxOTIgQzE2NC44NzUgMTg5LjkzOCAxNjQuODc1IDE4OS45MzggMTY3IDE4NyBDMTY4LjU0OSAxODUuOTg3IDE3MC4xMzggMTg1LjAzNCAxNzEuNzUgMTg0LjEyNSBDMTc1Ljk5MSAxODEuNyAxNzkuNDY4IDE3OC45OTggMTgzLjA4MiAxNzUuNzMgQzE5MS4xMDQgMTY4LjQ5MyAxOTguOTk3IDE2NC41NTYgMjA5LjgxMiAxNjMuMTg4IEMyMTQuNzg0IDE2Mi40ODQgMjE4Ljc4NyAxNjAuODM2IDIyMy4xODggMTU4LjUgQzIzMi40MTUgMTUzLjYwNSAyNDAuNjQyIDE1Mi42NjYgMjUxIDE1MiBDMjUwLjAxIDE1MS4zNCAyNDkuMDIgMTUwLjY4IDI0OCAxNTAgQzI0OC4zNjUgMTQ2LjcxNiAyNDkuNzEgMTQ0LjQyMSAyNTIuMDggMTQyLjEzIEMyNTYuNTc1IDEzOS40ODUgMjYyLjM1MyAxMzkuNzkxIDI2Ny40MzggMTM5LjQzOCBDMjg3LjI4MyAxMzcuNjY0IDMwNS4wMjggMTMzLjM5OSAzMTkgMTE4IEMzMjkuMjMgMTA0Ljc0MSAzMzIuNjAyIDkwLjAzNyAzMzAuNTc0IDczLjUzNSBDMzI3LjE4NSA1NS4wNSAzMTcuMDQ2IDQwLjg1OSAzMDIgMzAgQzI1Ni4xNDEgLTEuMzA4IDIwMy44IDI0LjkzMSAxNjYuMjM0IDU1LjkyNCBaIE0tMjQgMTAzIEMtMjMgMTA1IC0yMyAxMDUgLTIzIDEwNSBaIE0tMjcgMTA3IEMtMjYgMTA5IC0yNiAxMDkgLTI2IDEwOSBaIE0tMjU0IDExNSBDLTI1MyAxMTcgLTI1MyAxMTcgLTI1MyAxMTcgWiBNLTMyIDExNSBDLTMxIDExNyAtMzEgMTE3IC0zMSAxMTcgWiBNLTI1NSAxMTcgQy0yNTQgMTE5IC0yNTQgMTE5IC0yNTQgMTE5IFogTS0zMyAxMTcgQy0zMyAxMjAgLTMzIDEyMCAtMzMgMTIwIFogTS0yNTYgMTE5IEMtMjU1IDEyMSAtMjU1IDEyMSAtMjU1IDEyMSBaIE0tMjUwIDEyMCBDLTI0OSAxMjIgLTI0OSAxMjIgLTI0OSAxMjIgWiBNLTM1IDEyMCBDLTM0IDEyMiAtMzQgMTIyIC0zNCAxMjIgWiBNLTI1NyAxMjEgQy0yNTcgMTI0IC0yNTcgMTI0IC0yNTcgMTI0IFogTS0yNTEgMTIyIEMtMjUwIDEyNCAtMjUwIDEyNCAtMjUwIDEyNCBaIE0tMzYgMTIyIEMtMzUgMTI0IC0zNSAxMjQgLTM1IDEyNCBaIE0tMjU5IDEyNCBDLTI1OCAxMjYgLTI1OCAxMjYgLTI1OCAxMjYgWiBNLTM3IDEyNCBDLTM3LjM0IDEyNC41NDcgLTM3LjM0IDEyNC41NDcgLTM5LjA2MiAxMjcuMzEyIEMtMzkuMjU0IDEyNy42MiAtMzkuMjU0IDEyNy42MiAtNDAuMjIzIDEyOS4xNzYgQy00MSAxMzEgLTQxIDEzMSAtNDAgMTM0IEMtMzkuMzAzIDEzMi43MTMgLTM4LjYxOCAxMzEuNDIxIC0zNy45MzggMTMwLjEyNSBDLTM3LjU1NSAxMjkuNDA2IC0zNy4xNzIgMTI4LjY4NiAtMzYuNzc3IDEyNy45NDUgQy0zNi42NDkgMTI3LjYyNCAtMzYuNjQ5IDEyNy42MjQgLTM2IDEyNiBDLTM2LjMzIDEyNS4zNCAtMzYuNjYgMTI0LjY4IC0zNyAxMjQgWiBNLTI1MyAxMjUgQy0yNTIgMTI3IC0yNTIgMTI3IC0yNTIgMTI3IFogTS0yNjEgMTI3IEMtMjYwIDEyOSAtMjYwIDEyOSAtMjYwIDEyOSBaIE0tMjYzIDEzMCBDLTI2MiAxMzIgLTI2MiAxMzIgLTI2MiAxMzIgWiBNLTI2NSAxMzMgQy0yNjUuNjYgMTM0LjMyIC0yNjYuMzIgMTM1LjY0IC0yNjcgMTM3IEMtMjY2LjAxIDEzNi4zNCAtMjY1LjAyIDEzNS42OCAtMjY0IDEzNSBDLTI2NC4zMyAxMzQuMzQgLTI2NC42NiAxMzMuNjggLTI2NSAxMzMgWiBNLTQyIDEzNCBDLTQxIDEzNiAtNDEgMTM2IC00MSAxMzYgWiBNNjMgMTM0IEM2NC4zMiAxMzYuMzEgNjUuNjQgMTM4LjYyIDY3IDE0MSBDNjcuNjYgMTQxIDY4LjMyIDE0MSA2OSAxNDEgQzY5IDE0MS42NiA2OSAxNDIuMzIgNjkgMTQzIEM2OS42NiAxNDMgNzAuMzIgMTQzIDcxIDE0MyBDNzEuMTEzIDE0My4yNzggNzEuMTEzIDE0My4yNzggNzEuNjg4IDE0NC42ODggQzczLjk3NiAxNDguNzIgNzcuMTc2IDE1MS40NTEgODEgMTU0IEM3OS42NzMgMTUxLjA3OCA3OC4yMDggMTQ4LjkzNSA3NS45OTYgMTQ2LjYxNyBDNzUuNDIxIDE0Ni4wMDcgNzQuODQ1IDE0NS4zOTggNzQuMjUyIDE0NC43NyBDNzMuNjUzIDE0NC4xNDQgNzMuMDU0IDE0My41MTkgNzIuNDM4IDE0Mi44NzUgQzcxLjI0NyAxNDEuNjI0IDcwLjA1OCAxNDAuMzcyIDY4Ljg3MSAxMzkuMTE3IEM2OC42MDggMTM4Ljg0MiA2OC42MDggMTM4Ljg0MiA2Ny4yNzUgMTM3LjQ0OSBDNjYgMTM2IDY2IDEzNiA2NSAxMzQgQzY0LjM0IDEzNCA2My42OCAxMzQgNjMgMTM0IFogTS0yNTQgMTM1IEMtMjYyLjQ3IDE0MS44NDUgLTI3MC43NTUgMTQ4Ljg4NyAtMjc5IDE1NiBDLTI3NC44MzQgMTU2IC0yNzIuNzM3IDE1My43NDUgLTI2OS42MjUgMTUxLjI1IEMtMjY5LjA2IDE1MC44MDcgLTI2OC40OTYgMTUwLjM2MyAtMjY3LjkxNCAxNDkuOTA2IEMtMjY2LjggMTQ5LjAyOSAtMjY1LjY4OSAxNDguMTQ3IC0yNjQuNTgzIDE0Ny4yNiBDLTI2My4xMDMgMTQ2LjA4MiAtMjYxLjU5NSAxNDQuOTM4IC0yNjAuMDg2IDE0My43OTcgQy0yNTkuNzQyIDE0My41IC0yNTkuNzQyIDE0My41IC0yNTggMTQyIEMtMjU4IDE0MS4zNCAtMjU4IDE0MC42OCAtMjU4IDE0MCBDLTI1Ni42OCAxMzkuMzQgLTI1NS4zNiAxMzguNjggLTI1NCAxMzggQy0yNTQgMTM3LjAxIC0yNTQgMTM2LjAyIC0yNTQgMTM1IFogTS00MyAxMzYgQy00My4zMyAxMzcuNjUgLTQzLjY2IDEzOS4zIC00NCAxNDEgQy00My4zNCAxNDAuMzQgLTQyLjY4IDEzOS42OCAtNDIgMTM5IEMtNDIuMzMgMTM4LjAxIC00Mi42NiAxMzcuMDIgLTQzIDEzNiBaIE01NyAxMzcgQzU4LjU2IDE0MC42MDcgNjAuNzU4IDE0My4yMTIgNjMuMzc1IDE0Ni4xMjUgQzY0LjE0NiAxNDYuOTk0IDY0LjkxNyAxNDcuODYzIDY1LjcxMSAxNDguNzU4IEM2Ny43NzkgMTUwLjc4MyA2OS4zNDcgMTUxLjkyMiA3MiAxNTMgQzcxLjY3IDE1Mi4wMSA3MS4zNCAxNTEuMDIgNzEgMTUwIEM3MC4zNCAxNTAgNjkuNjggMTUwIDY5IDE1MCBDNjguNzY0IDE0OS40MzggNjguNTI4IDE0OC44NzYgNjguMjg1IDE0OC4yOTcgQzY2LjcwMiAxNDUuNDY3IDY0Ljc0OCAxNDMuNTIgNjIuNDM4IDE0MS4yNSBDNjEuNjMyIDE0MC40NTEgNjAuODI2IDEzOS42NTIgNTkuOTk2IDEzOC44MjggQzU4IDEzNyA1OCAxMzcgNTcgMTM3IFogTS0yNjkgMTM4IEMtMjY5Ljk5IDEzOC45OSAtMjcwLjk4IDEzOS45OCAtMjcyIDE0MSBDLTI3MS42NyAxNDEuNjYgLTI3MS4zNCAxNDIuMzIgLTI3MSAxNDMgQy0yNzAuMDEgMTQyLjAxIC0yNjkuMDIgMTQxLjAyIC0yNjggMTQwIEMtMjY4LjMzIDEzOS4zNCAtMjY4LjY2IDEzOC42OCAtMjY5IDEzOCBaIE0tNDUgMTQxIEMtNDQgMTQzIC00NCAxNDMgLTQ0IDE0MyBaIE0tNDYgMTQ0IEMtNDUgMTQ2IC00NSAxNDYgLTQ1IDE0NiBaIE0tMjU5Ljc1IDE1MSBDLTI2MC4zNTIgMTUxLjQ3NyAtMjYwLjk1NCAxNTEuOTU0IC0yNjEuNTc0IDE1Mi40NDUgQy0yNjMuMDU2IDE1My42MjIgLTI2NC41MjkgMTU0LjgxIC0yNjYgMTU2IEMtMjY1LjY3IDE1Ni4xNjUgLTI2NS42NyAxNTYuMTY1IC0yNjQgMTU3IEMtMjYxLjc0MiAxNTUuODI0IC0yNTkuNjQ0IDE1NC42MDggLTI1Ny41IDE1My4yNSBDLTI1Ni45MDYgMTUyLjg4OSAtMjU2LjMxMSAxNTIuNTI4IC0yNTUuNjk5IDE1Mi4xNTYgQy0yNTIuNzE4IDE1MC4yOTkgLTI1MC45NzYgMTQ4Ljk2NCAtMjQ5IDE0NiBDLTI1My45ODYgMTQ2IC0yNTYuMDY2IDE0OC4wMDQgLTI1OS43NSAxNTEgWiBNLTI4MSAxNTAgQy0yODIuNjI1IDE1MiAtMjgyLjYyNSAxNTIgLTI4NCAxNTQgQy0yODAuMTI1IDE1Mi4yNSAtMjgwLjEyNSAxNTIuMjUgLTI3OSAxNTAgQy0yNzkuNjYgMTUwIC0yODAuMzIgMTUwIC0yODEgMTUwIFogTS0yNzAuNjI1IDE1My43NSBDLTI4MS43MTIgMTYzLjA3NSAtMjkzLjg5NCAxNzEuMDY5IC0zMDYgMTc5IEMtMzA1LjM0IDE3OS4zMyAtMzA0LjY4IDE3OS42NiAtMzA0IDE4MCBDLTI5My41MDEgMTc0Ljc4NSAtMjg0LjA2MiAxNjcuMTIgLTI3NC42NzMgMTYwLjE4IEMtMjczIDE1OSAtMjczIDE1OSAtMjcxIDE1OCBDLTI3MSAxNTcuMzQgLTI3MSAxNTYuNjggLTI3MSAxNTYgQy0yNzAuMjM3IDE1NS43NTIgLTI2OS40NzQgMTU1LjUwNSAtMjY4LjY4OCAxNTUuMjUgQy0yNjUuNzY0IDE1My44OSAtMjY0LjcgMTUyLjY4NCAtMjYzIDE1MCBDLTI2Ni45MTggMTUwIC0yNjcuNzAxIDE1MS4xOTcgLTI3MC42MjUgMTUzLjc1IFogTTU1IDE1MiBDNTUuNjYgMTUyLjMzIDU1LjY2IDE1Mi4zMyA1OSAxNTQgQzU4LjY3IDE1My4zNCA1OC4zNCAxNTIuNjggNTggMTUyIEM1Ny4wMSAxNTIgNTYuMDIgMTUyIDU1IDE1MiBaIE01OSAxNTQgQzU5Ljk5IDE1NC45OSA2MC45OCAxNTUuOTggNjIgMTU3IEM2Mi42NiAxNTYuNjcgNjMuMzIgMTU2LjM0IDY0IDE1NiBDNjMuMTc1IDE1NS42NyA2My4xNzUgMTU1LjY3IDU5IDE1NCBaIE02NyAxNTQgQzY3IDE1NC42NiA2NyAxNTUuMzIgNjcgMTU2IEM2OC45NjEgMTU3LjM4OSA3MC45NjIgMTU4LjcyNiA3MyAxNjAgQzczLjY2IDE1OS42NyA3NC4zMiAxNTkuMzQgNzUgMTU5IEM3NC4wNTEgMTU4LjE3NSA3My4xMDIgMTU3LjM1IDcyLjEyNSAxNTYuNSBDNzEuNTkxIDE1Ni4wMzYgNzEuMDU4IDE1NS41NzIgNzAuNTA4IDE1NS4wOTQgQzY5IDE1NCA2OSAxNTQgNjcgMTU0IFogTTgxIDE1NCBDODIuMzI5IDE1Ny4wNzMgODMuNTg1IDE1OC43NCA4Ni4zMTYgMTYwLjY2NCBDODYuNjUzIDE2MC45MDMgODYuNjUzIDE2MC45MDMgODguMzU1IDE2Mi4xMTEgQzg5LjA4NCAxNjIuNjEgODkuODEyIDE2My4xMSA5MC41NjIgMTYzLjYyNSBDOTEuMzIgMTY0LjE1IDkyLjA3OCAxNjQuNjc1IDkyLjg1OSAxNjUuMjE2IEMxMDUuOTc2IDE3NC4xODcgMTE5LjE0OSAxODEuMzQyIDEzNCAxODcgQzEzNC45MjMgMTg3LjQxMiAxMzUuODQ2IDE4Ny44MjUgMTM2Ljc5NyAxODguMjUgQzEzOSAxODkgMTM5IDE4OSAxNDIgMTg4IEMxNDEuMzE5IDE4Ny43MzIgMTQwLjYzOSAxODcuNDY0IDEzOS45MzggMTg3LjE4OCBDMTIxLjI1NCAxNzkuNjM1IDEwMi44NDkgMTcwLjMxNSA4Ny4yODkgMTU3LjQwMyBDODMuMTc5IDE1NCA4My4xNzkgMTU0IDgxIDE1NCBaIE0tMjg3IDE1NSBDLTI4Ny4zNTIgMTU1LjI3OCAtMjg3LjM1MiAxNTUuMjc4IC0yODkuMTMzIDE1Ni42ODggQy0zMDIuNjYyIDE2Ny4xNDMgLTMxNy43MDMgMTc0LjUwMiAtMzMzIDE4MiBDLTMyOS40MTcgMTgzLjE5NCAtMzI4LjkwMSAxODIuNzg3IC0zMjUuNjA1IDE4MS4yMjcgQy0zMjQuNzM5IDE4MC44MTggLTMyMy44NzIgMTgwLjQxIC0zMjIuOTggMTc5Ljk5IEMtMzIyLjUxOSAxNzkuNzY1IC0zMjIuNTE5IDE3OS43NjUgLTMyMC4xODggMTc4LjYyNSBDLTMxOS4yNDQgMTc4LjE2OCAtMzE4LjMgMTc3LjcxMSAtMzE3LjMyNyAxNzcuMjQxIEMtMzA1LjU2IDE3MS40NDEgLTI5NS4wMzYgMTY0LjQ4NiAtMjg1IDE1NiBDLTI4NS42NiAxNTUuNjcgLTI4Ni4zMiAxNTUuMzQgLTI4NyAxNTUgWiBNLTI1Ni44MTIgMTU4LjUgQy0yNTcuMzkzIDE1OC43MzIgLTI1Ny4zOTMgMTU4LjczMiAtMjYwLjMzMiAxNTkuOTA2IEMtMjYxLjIxMiAxNjAuMjY3IC0yNjIuMDkzIDE2MC42MjggLTI2MyAxNjEgQy0yNjIuNjcgMTYxLjY2IC0yNjIuMzQgMTYyLjMyIC0yNjIgMTYzIEMtMjYxLjQyIDE2Mi44MDcgLTI2MC44NCAxNjIuNjEzIC0yNjAuMjQyIDE2Mi40MTQgQy0yNTkuNDYxIDE2Mi4xNTQgLTI1OC42OCAxNjEuODkzIC0yNTcuODc1IDE2MS42MjUgQy0yNTcuNDY2IDE2MS40ODggLTI1Ny40NjYgMTYxLjQ4OCAtMjU1LjM5NSAxNjAuNzkzIEMtMjUzLjQ1OCAxNjAuMTUyIC0yNTEuNTEyIDE1OS41NCAtMjQ5LjU2MiAxNTguOTM4IEMtMjQ3IDE1OCAtMjQ3IDE1OCAtMjQ1IDE1NiBDLTI0OS40NzMgMTU1LjY2MyAtMjUyLjY4NSAxNTYuODMyIC0yNTYuODEyIDE1OC41IFogTS0yODMgMTU5IEMtMjgzLjMzIDE1OS42NiAtMjgzLjY2IDE2MC4zMiAtMjg0IDE2MSBDLTI4My4wMSAxNjAuNjcgLTI4Mi4wMiAxNjAuMzQgLTI4MSAxNjAgQy0yODEuNjYgMTU5LjY3IC0yODIuMzIgMTU5LjM0IC0yODMgMTU5IFogTTc1IDE2MCBDNzYuNTQ3IDE2NC41NDYgODAuMSAxNjYuNTcgODMuODc1IDE2OS4xODggQzg0LjUgMTY5LjYzOCA4NS4xMjUgMTcwLjA4OSA4NS43NyAxNzAuNTUzIEM4OC44NTYgMTcyLjcyOSA5MS4yNTUgMTc0LjIzNCA5NSAxNzUgQzkxLjg3NCAxNzEuNjA2IDg5LjQzNSAxNjkuMzk0IDg1IDE2OCBDODUgMTY3LjM0IDg1IDE2Ni42OCA4NSAxNjYgQzgzLjA2NiAxNjQuNDkyIDgzLjA2NiAxNjQuNDkyIDgwLjU2MiAxNjIuODc1IEM3OS43MzkgMTYyLjMzNiA3OC45MTUgMTYxLjc5NyA3OC4wNjYgMTYxLjI0MiBDNzYgMTYwIDc2IDE2MCA3NSAxNjAgWiBNLTI4NyAxNjIgQy0yODcuMzMgMTYyLjY2IC0yODcuNjYgMTYzLjMyIC0yODggMTY0IEMtMjg3LjAxIDE2My42NyAtMjg2LjAyIDE2My4zNCAtMjg1IDE2MyBDLTI4NS42NiAxNjIuNjcgLTI4Ni4zMiAxNjIuMzQgLTI4NyAxNjIgWiBNLTMwNSAxNzQgQy0zMDUuMzMgMTc0LjY2IC0zMDUuNjYgMTc1LjMyIC0zMDYgMTc2IEMtMzA1LjAxIDE3NS42NyAtMzA0LjAyIDE3NS4zNCAtMzAzIDE3NSBDLTMwMy42NiAxNzQuNjcgLTMwNC4zMiAxNzQuMzQgLTMwNSAxNzQgWiBNLTU2IDE3NCBDLTU1IDE3NiAtNTUgMTc2IC01NSAxNzYgWiBNOTUgMTc1IEM5NS4zMyAxNzUuNjYgOTUuNjYgMTc2LjMyIDk2IDE3NyBDOTYuNjYgMTc2LjY3IDk3LjMyIDE3Ni4zNCA5OCAxNzYgQzk3LjAxIDE3NS42NyA5Ni4wMiAxNzUuMzQgOTUgMTc1IFogTS0zMTEuNzE1IDE3Ny43NDQgQy0zMTIuNDc2IDE3OC4xMjUgLTMxMy4yMzcgMTc4LjUwNSAtMzE0LjAyIDE3OC44OTcgQy0zMTQuODQxIDE3OS4zMTIgLTMxNS42NjIgMTc5LjcyOCAtMzE2LjUwOCAxODAuMTU2IEMtMzE3LjM0OCAxODAuNTc4IC0zMTguMTg5IDE4MSAtMzE5LjA1NSAxODEuNDM0IEMtMzIxLjc0NyAxODIuNzg2IC0zMjQuNDM2IDE4NC4xNDMgLTMyNy4xMjUgMTg1LjUgQy0zMjguOTQ2IDE4Ni40MTYgLTMzMC43NjggMTg3LjMzMSAtMzMyLjU5IDE4OC4yNDYgQy0zMzcuMDYyIDE5MC40OTMgLTM0MS41MzIgMTkyLjc0NSAtMzQ2IDE5NSBDLTM0Mi42MTQgMTk2LjEyOSAtMzQyLjE3NSAxOTUuOTQxIC0zMzkuMDQzIDE5NC42MjkgQy0zMzguMjY2IDE5NC4zMDYgLTMzNy40OSAxOTMuOTgyIC0zMzYuNjkgMTkzLjY0OSBDLTMzNS44NjQgMTkzLjI5MSAtMzM1LjAzOCAxOTIuOTMyIC0zMzQuMTg4IDE5Mi41NjIgQy0zMzMuMzQyIDE5Mi4yIC0zMzIuNDk2IDE5MS44MzcgLTMzMS42MjUgMTkxLjQ2NCBDLTMxMi41MiAxODMuMTAxIC0zMTIuNTIgMTgzLjEwMSAtMzA2IDE3NiBDLTMwOC40MDcgMTc2IC0zMDkuNTY5IDE3Ni42NjQgLTMxMS43MTUgMTc3Ljc0NCBaIE0tNTcgMTc3IEMtNTYgMTc5IC01NiAxNzkgLTU2IDE3OSBaIE05OCAxNzcgQzk4Ljk5IDE3Ny45OSA5OS45OCAxNzguOTggMTAxIDE4MCBDMTAxLjY2IDE3OS42NyAxMDIuMzIgMTc5LjM0IDEwMyAxNzkgQzEwMi4xNzUgMTc4LjY3IDEwMi4xNzUgMTc4LjY3IDk4IDE3NyBaIE0xMDcgMTc4IEMxMTAuMTQ0IDE4MS4zMjkgMTEzLjY5NiAxODMuMzkxIDExNy42MjUgMTg1LjY4OCBDMTE4LjM3MiAxODYuMTI1IDExOS4xMTkgMTg2LjU2MyAxMTkuODg4IDE4Ny4wMTQgQzEzMC4wNzEgMTkyLjg4MyAxNDAuODE0IDE5OC4zMTkgMTUyIDIwMiBDMTUyLjk5IDIwMS42NyAxNTMuOTggMjAxLjM0IDE1NSAyMDEgQzE0Ny40MSAxOTcuNyAxMzkuODIgMTk0LjQgMTMyIDE5MSBDMTMyLjMzIDE5MC4zNCAxMzIuNjYgMTg5LjY4IDEzMyAxODkgQzEzMi4zOTcgMTg4LjgwNyAxMzEuNzkzIDE4OC42MTMgMTMxLjE3MiAxODguNDE0IEMxMzAuMzczIDE4OC4xNTQgMTI5LjU3MyAxODcuODkzIDEyOC43NSAxODcuNjI1IEMxMjcuOTYxIDE4Ny4zNyAxMjcuMTcyIDE4Ny4xMTUgMTI2LjM1OSAxODYuODUyIEMxMjEuMDk1IDE4NC45NTEgMTE2LjMzIDE4MS45NyAxMTEuNDYxIDE3OS4yNDIgQzEwOSAxNzggMTA5IDE3OCAxMDcgMTc4IFogTS01OCAxODAgQy01NyAxODMgLTU3IDE4MyAtNTcgMTgzIFogTTEwMyAxODAgQzEwOC45NzUgMTg2LjMxMyAxMTYuNzkgMTg5Ljk4OSAxMjQuNDM4IDE5My45MzggQzEyNS4wNDEgMTk0LjI1NiAxMjUuNjQ0IDE5NC41NzUgMTI2LjI2NSAxOTQuOTA0IEMxMjcuODA2IDE5NS42ODEgMTI5LjQwMSAxOTYuMzQ5IDEzMSAxOTcgQzEzMS45OSAxOTYuNjcgMTMyLjk4IDE5Ni4zNCAxMzQgMTk2IEMxMjYuNjM3IDE5MS43MzQgMTE5LjI0MiAxODcuNTM1IDExMS43NSAxODMuNSBDMTExLjEwNyAxODMuMTUgMTEwLjQ2MyAxODIuOCAxMDkuODAxIDE4Mi40MzkgQzEwNS4yMzYgMTgwIDEwNS4yMzYgMTgwIDEwMyAxODAgWiBNLTMxMiAxODIgQy0zMTIuMzMgMTgyLjY2IC0zMTIuNjYgMTgzLjMyIC0zMTMgMTg0IEMtMzEyLjAxIDE4My42NyAtMzExLjAyIDE4My4zNCAtMzEwIDE4MyBDLTMxMC42NiAxODIuNjcgLTMxMS4zMiAxODIuMzQgLTMxMiAxODIgWiBNLTU5IDE4MyBDLTU4IDE4NSAtNTggMTg1IC01OCAxODUgWiBNLTMyMCAxODcgQy0zMTkuNjcgMTg3LjE2NSAtMzE5LjY3IDE4Ny4xNjUgLTMxOCAxODggQy0zMTUuMzc1IDE4Ny4wNjIgLTMxNS4zNzUgMTg3LjA2MiAtMzEzIDE4NiBDLTMxMyAxODUuMzQgLTMxMyAxODQuNjggLTMxMyAxODQgQy0zMTUuODk1IDE4NCAtMzE3LjU5NyAxODUuNDgyIC0zMjAgMTg3IFogTS02MCAxODYgQy01OSAxODggLTU5IDE4OCAtNTkgMTg4IFogTS02MSAxODggQy02MCAxOTEgLTYwIDE5MSAtNjAgMTkxIFogTS02MiAxOTEgQy02MSAxOTMgLTYxIDE5MyAtNjEgMTkzIFogTS02MyAxOTMgQy02MiAxOTUgLTYyIDE5NSAtNjIgMTk1IFogTS02NCAxOTUgQy02MyAxOTcgLTYzIDE5NyAtNjMgMTk3IFogTS02NiAyMDAgQy02NSAyMDIgLTY1IDIwMiAtNjUgMjAyIFogTS02OCAyMDMgQy02NyAyMDUgLTY3IDIwNSAtNjcgMjA1IFogTS03MiAyMTAgQy03MSAyMTIgLTcxIDIxMiAtNzEgMjEyIFogTS03MyAyMTIgQy03MiAyMTQgLTcyIDIxNCAtNzIgMjE0IFogTS03NCAyMTQgQy03MyAyMTYgLTczIDIxNiAtNzMgMjE2IFogTS03NiAyMTcgQy03NSAyMTkgLTc1IDIxOSAtNzUgMjE5IFogTS03NyAyMTkgQy03NiAyMjEgLTc2IDIyMSAtNzYgMjIxIFogTS03OCAyMjEgQy03NyAyMjMgLTc3IDIyMyAtNzcgMjIzIFogTS03OSAyMjMgQy03OCAyMjUgLTc4IDIyNSAtNzggMjI1IFogTS04MCAyMjUgQy04MC4zMyAyMjYuMzIgLTgwLjY2IDIyNy42NCAtODEgMjI5IEMtODAuMzQgMjI4LjY3IC03OS42OCAyMjguMzQgLTc5IDIyOCBDLTc5LjMzIDIyNy4wMSAtNzkuNjYgMjI2LjAyIC04MCAyMjUgWiBNLTgyIDIzMCBDLTgxIDIzMiAtODEgMjMyIC04MSAyMzIgWiBNLTgzIDIzMiBDLTgyIDIzNCAtODIgMjM0IC04MiAyMzQgWiBNLTg0IDIzNCBDLTgzIDIzNiAtODMgMjM2IC04MyAyMzYgWiBNLTg2IDIzOSBDLTg1IDI0MiAtODUgMjQyIC04NSAyNDIgWiBNLTg4IDI0NiBDLTg3IDI0OSAtODcgMjQ5IC04NyAyNDkgWiBNLTkwIDI1NSBDLTg5IDI1OCAtODkgMjU4IC04OSAyNTggWiBNLTkzIDMwMiBDLTkzIDMwMy42NSAtOTMgMzA1LjMgLTkzIDMwNyBDLTkyLjY3IDMwNyAtOTIuMzQgMzA3IC05MiAzMDcgQy05MiAzMDUuMzUgLTkyIDMwMy43IC05MiAzMDIgQy05Mi4zMyAzMDIgLTkyLjY2IDMwMiAtOTMgMzAyIFogIiBmaWxsPSIjRTU5QTlGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1ODcsNTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjM0OSAwLjAwMSAwLjM0OSAwLjAwMSAyLjExOCAwLjAwNiBDMi44MiAwLjAwNyAzLjUyMiAwLjAwNyA0LjI0NSAwLjAwOCBDMzQuNjI3IDAuMTE2IDYyLjg5OCA5Ljc0MyA4NC43NDMgMzEuMzgxIEMxMDMuMDcgNTAuMTMxIDExMi40NjcgNzQuMjgyIDExMy43NDMgMTAwLjM4MSBDMTEzLjc2OSAxMDAuODExIDExMy43NjkgMTAwLjgxMSAxMTMuOTAzIDEwMi45ODcgQzExNC44MTMgMTMxLjAzIDEwNC4wNDcgMTU0LjAyNCA4OS4yMzkgMTc3LjAwNiBDODIuMzY2IDE4Ny45MTcgNzkuMjMzIDE5OS40MjggODAuNzQzIDIxMi4zODEgQzgyLjEyMSAyMTguMTg3IDg0LjA3MyAyMjQuMDQgODYuNzQzIDIyOS4zODEgQzg2Ljc4MyAyMzEuNzE0IDg2Ljc4NiAyMzQuMDQ4IDg2Ljc0MyAyMzYuMzgxIEM4NC44NjggMjM3LjAwNiA4NC44NjggMjM3LjAwNiA4Mi43NDMgMjM3LjM4MSBDODIuMDgzIDIzNi43MjEgODEuNDIzIDIzNi4wNjEgODAuNzQzIDIzNS4zODEgQzgwLjQxMyAyMzcuMDMxIDgwLjA4MyAyMzguNjgxIDc5Ljc0MyAyNDAuMzgxIEM3OC4wOTMgMjQwLjcxMSA3Ni40NDMgMjQxLjA0MSA3NC43NDMgMjQxLjM4MSBDNzQuNDEzIDI0MC4wNjEgNzQuMDgzIDIzOC43NDEgNzMuNzQzIDIzNy4zODEgQzczLjA4MyAyMzcuMzgxIDcyLjQyMyAyMzcuMzgxIDcxLjc0MyAyMzcuMzgxIEM3MS40MTMgMjM4LjA0MSA3MS4wODMgMjM4LjcwMSA3MC43NDMgMjM5LjM4MSBDNjkuMSAyNDAuNzQzIDY3LjQzNSAyNDIuMDggNjUuNzQzIDI0My4zODEgQzY0LjQyMyAyNDIuNzIxIDYzLjEwMyAyNDIuMDYxIDYxLjc0MyAyNDEuMzgxIEM2MS43NDMgMjQwLjA2MSA2MS43NDMgMjM4Ljc0MSA2MS43NDMgMjM3LjM4MSBDNjEuMDgzIDIzNy4zODEgNjAuNDIzIDIzNy4zODEgNTkuNzQzIDIzNy4zODEgQzU5LjA4MyAyMzkuMDMxIDU4LjQyMyAyNDAuNjgxIDU3Ljc0MyAyNDIuMzgxIEM1NS40MyAyNDIuMjU2IDU1LjQzIDI0Mi4yNTYgNTIuNzQzIDI0MS4zODEgQzUwLjkzIDIzOC4zMTkgNTAuOTMgMjM4LjMxOSA0OS43NDMgMjM1LjM4MSBDNDkuNDU0IDIzNS43MjEgNDkuNDU0IDIzNS43MjEgNDcuOTkzIDIzNy40NDQgQzQ3LjI1IDIzOC4wODMgNDYuNTA4IDIzOC43MjIgNDUuNzQzIDIzOS4zODEgQzQzLjQ5MyAyMzkuMTMxIDQzLjQ5MyAyMzkuMTMxIDQxLjc0MyAyMzguMzgxIEM0MS40MTMgMjM3LjA2MSA0MS4wODMgMjM1Ljc0MSA0MC43NDMgMjM0LjM4MSBDMzkuMDkzIDIzNS4wNDEgMzcuNDQzIDIzNS43MDEgMzUuNzQzIDIzNi4zODEgQzM1LjQxMyAyMzQuNzMxIDM1LjA4MyAyMzMuMDgxIDM0Ljc0MyAyMzEuMzgxIEMzNC41MTYgMjMxLjYyOSAzNC41MTYgMjMxLjYyOSAzMy4zNjggMjMyLjg4MSBDMzEuNzQzIDIzNC4zODEgMzEuNzQzIDIzNC4zODEgMjkuNzQzIDIzNC4zODEgQzMwLjg3IDIzMS42MTMgMzIuMDA2IDIzMC4xMjUgMzQuMTggMjI4LjAwNiBDMzkuNjc5IDIyMi4zNzQgNDAuMjMyIDIxNy4wMTcgNDAuNDMgMjA5LjUwNiBDNDAuNDQ4IDIwOS4wNjYgNDAuNDQ4IDIwOS4wNjYgNDAuNTM0IDIwNi44NDIgQzQwLjYxNiAyMDQuNjg5IDQwLjY4MSAyMDIuNTM1IDQwLjc0MyAyMDAuMzgxIEMzOS4wOTMgMjAwLjM4MSAzNy40NDMgMjAwLjM4MSAzNS43NDMgMjAwLjM4MSBDMzQuNzc2IDE5Ny4yNTkgMzQuNzUzIDE5NC44NiAzNS4xOCAxOTEuNjMxIEMzNS4yMzEgMTkxLjIzMSAzNS4yMzEgMTkxLjIzMSAzNS40ODkgMTg5LjIwOSBDMzUuNTczIDE4OC42MDYgMzUuNjU3IDE4OC4wMDMgMzUuNzQzIDE4Ny4zODEgQzM0Ljc1MyAxODcuNzExIDMzLjc2MyAxODguMDQxIDMyLjc0MyAxODguMzgxIEMzMC43MzQgMTg4LjEwNSAyOC43MzEgMTg3Ljc3OSAyNi43NDMgMTg3LjM4MSBDMjYuNzQzIDE4NS43MzEgMjYuNzQzIDE4NC4wODEgMjYuNzQzIDE4Mi4zODEgQzI3LjQwMyAxODIuMDUxIDI4LjA2MyAxODEuNzIxIDI4Ljc0MyAxODEuMzgxIEMyOC43NDMgMTgzLjAzMSAyOC43NDMgMTg0LjY4MSAyOC43NDMgMTg2LjM4MSBDMjkuNjM1IDE4NS44NzYgMzAuNTI3IDE4NS4zNyAzMS40NDYgMTg0Ljg1IEMzMi42MjggMTg0LjE5MyAzMy44MSAxODMuNTM3IDM0Ljk5MyAxODIuODgxIEMzNS41NzkgMTgyLjU0NyAzNi4xNjYgMTgyLjIxMyAzNi43NyAxODEuODY5IEM0MC4xMjkgMTgwLjAyIDQxLjgwOSAxNzkuMzgxIDQ1Ljc0MyAxNzkuMzgxIEM0NS4wNjIgMTg0LjY3OSA0Mi41MDUgMTg3LjcyNiAzOS4zMzcgMTkxLjg4MSBDMzcuNjkzIDE5NC40NiAzNy4xMyAxOTYuMzczIDM2Ljc0MyAxOTkuMzgxIEM0My4xNzIgMTk1LjIzOCA0My4xNzIgMTk1LjIzOCA0NS43NDMgMTkyLjM4MSBDNDYuNDAzIDE5Mi43MTEgNDcuMDYzIDE5My4wNDEgNDcuNzQzIDE5My4zODEgQzQ3LjA4MyAxOTQuMzcxIDQ2LjQyMyAxOTUuMzYxIDQ1Ljc0MyAxOTYuMzgxIEM0NC4yNzUgMjAxLjY0NiA0My40NTUgMjA2LjkwOCA0My43NDMgMjEyLjM4MSBDNDQuNTE0IDIxMS4xNTIgNDUuMjg1IDIwOS45MjMgNDYuMDU1IDIwOC42OTQgQzQ2LjQ4NSAyMDguMDA5IDQ2LjkxNCAyMDcuMzI1IDQ3LjM1NiAyMDYuNjE5IEM0Ny41ODUgMjA2LjI1IDQ3LjU4NSAyMDYuMjUgNDguNzQzIDIwNC4zODEgQzQ5LjI3NCAyMDMuNjExIDQ5LjgwNSAyMDIuODQyIDUwLjM1MiAyMDIuMDQ5IEM1Mi4wNjUgMTk4Ljc2NCA1Mi4zMzMgMTk2LjA2MyA1Mi42OCAxOTIuMzgxIEM1My41MyAxODQuOTk1IDU1LjI5NyAxNzguNDIyIDU3Ljc0MyAxNzEuMzgxIEM1Ny4wODMgMTcxLjA1MSA1Ni40MjMgMTcwLjcyMSA1NS43NDMgMTcwLjM4MSBDNjEuMDQgMTYzLjc4NiA2Ny41MjQgMTU2LjEyMSA3NS43NDMgMTUzLjM4MSBDNzUuNzQzIDE1Mi43MjEgNzUuNzQzIDE1Mi4wNjEgNzUuNzQzIDE1MS4zODEgQzc3LjA1NyAxNTAuMDI5IDc4LjM5NSAxNDguNjk5IDc5Ljc0MyAxNDcuMzgxIEM4OC41MjMgMTM2LjU2MyA4OC41MjMgMTM2LjU2MyA4OS43NDMgMTI5LjM4MSBDODkuOTQ5IDEyOC4yMjYgOTAuMTU1IDEyNy4wNzEgOTAuMzY4IDEyNS44ODEgQzkxLjA5OCAxMTkuNDMgOTAuODE5IDExMi44NjUgOTAuNzQzIDEwNi4zODEgQzg5Ljc1MyAxMDYuMzgxIDg4Ljc2MyAxMDYuMzgxIDg3Ljc0MyAxMDYuMzgxIEM4Ny42NzUgMTA2LjY4NSA4Ny42NzUgMTA2LjY4NSA4Ny4zMzMgMTA4LjIyNSBDODMuMiAxMjUuMDU0IDc2LjI1IDEzOS4xMzUgNjEuNzQzIDE0OS4zODEgQzU5LjAyMiAxNTAuMTIyIDU2LjU4MiAxNTAuMTg5IDUzLjc0MyAxNTAuMzgxIEM1My43NDMgMTQ5LjcyMSA1My43NDMgMTQ5LjA2MSA1My43NDMgMTQ4LjM4MSBDNTQuODc3IDE0Ny44NjUgNTYuMDEyIDE0Ny4zNSA1Ny4xOCAxNDYuODE5IEM2OC43MTcgMTQwLjk5OSA3Ni4zNTEgMTMyLjQ5MyA4MC43NDMgMTIwLjM4MSBDODEuNTc0IDExNi45NDYgODIuMDY4IDExMy41MTMgODIuNDkzIDExMC4wMDYgQzgyLjYxMiAxMDkuMDUxIDgyLjczMSAxMDguMDk1IDgyLjg1NCAxMDcuMTExIEM4NS4yNyA4Ni4yNjggODQuMjc1IDY2Ljk2NSA3MC42NzcgNDkuNzY4IEM2OC40NDYgNDcuMjEyIDY2LjEzNSA0NC43ODYgNjMuNzQzIDQyLjM4MSBDNjMuMDc4IDQxLjY4MSA2Mi40MTMgNDAuOTgxIDYxLjcyNyA0MC4yNiBDNDUuNDIxIDI0LjI5NiAxOC45MDkgMTguMTIzIC0zLjE0MSAxOC4xMzIgQy0xMC44MzkgMTguMjI1IC0xNy44MzYgMTkuMjk0IC0yNS4yNTcgMjEuMzgxIEMtMjYuNjE0IDIxLjcyNiAtMjcuOTcgMjIuMDcgLTI5LjMyNyAyMi40MTIgQy0zOS42ODQgMjUuMTMyIC00OC45MjEgMjkuMTcxIC01OC4yNTcgMzQuMzgxIEMtNTguODI0IDM0LjY5NiAtNTguODI0IDM0LjY5NiAtNjEuNjkxIDM2LjI4NyBDLTY4LjczMyA0MC40MTMgLTc0LjgyIDQ1LjE4IC04MC45NDEgNTAuNTIyIEMtODUuOTc5IDU0LjkwOSAtOTEuMjc1IDU4Ljk2OSAtOTYuNTU2IDYzLjA1OCBDLTk4LjE3OCA2NC4zMiAtOTkuNzg5IDY1LjU5NCAtMTAxLjM5OCA2Ni44NzMgQy0xMTQuNzc1IDc3LjM5NCAtMTI4LjU5NyA4Ny4wNTQgLTE0NC4zODIgOTMuNiBDLTE0Ni4wMjMgOTQuMjg0IC0xNDcuNjQ0IDk1LjAxNiAtMTQ5LjI2MSA5NS43NTYgQy0xNjIuMjQgMTAwLjg0MiAtMTgwLjg0MyAxMDAuODc3IC0xOTMuOTQ1IDk2LjMxOSBDLTE5Ni4wNjkgOTUuMzg1IC0xOTguMTc0IDk0LjQwNCAtMjAwLjI1NyA5My4zODEgQy0yMDIuOTk4IDkyLjE1MyAtMjA1Ljc1NCA5MC45NTcgLTIwOC41MDcgODkuNzU2IEMtMjA5LjE4OCA4OS40NTUgLTIwOS44NjkgODkuMTU0IC0yMTAuNTcxIDg4Ljg0MyBDLTIyMi41MzggODMuNTcxIC0yMzQuNDY4IDgwLjkyNiAtMjQ3LjI1NyA4NS4zODEgQy0yNjEuMTI1IDkxLjIxNSAtMjc1LjczIDEwMS40NiAtMjgyLjI1NyAxMTUuMzgxIEMtMjgzLjAyIDExNi4yNDcgLTI4My43ODMgMTE3LjExNCAtMjg0LjU3IDExOC4wMDYgQy0yODguNDg0IDEyMi41MTYgLTI5MC42OSAxMjguMDQxIC0yOTMuMjU3IDEzMy4zODEgQy0yOTQuNDIzIDEzNS42NTIgLTI5NS41OSAxMzcuOTIzIC0yOTYuNzU3IDE0MC4xOTQgQy0zMDQuOTc2IDE1Ni41ODggLTMxMC4zNjcgMTc0LjA3MiAtMzE1LjUxNSAxOTEuNjMxIEMtMzE3LjIyNSAxOTcuNDUgLTMxOS4wNjQgMjAyLjIzIC0zMjIuMjU3IDIwNy4zODEgQy0zMjIuNjU5IDIwOC4zNjcgLTMyMy4wNjEgMjA5LjM1MyAtMzIzLjQ3NiAyMTAuMzY5IEMtMzI2LjE2NSAyMTYuNzc2IC0zMjkuOTM1IDIyMi42NzkgLTMzMy40MzEgMjI4LjY2OCBDLTMzNi45MyAyMzQuNzUzIC0zMzkuODYgMjQwLjc4NCAtMzQyLjI1NyAyNDcuMzgxIEMtMzQyLjYyOCAyNDguMzYzIC0zNDMgMjQ5LjM0NiAtMzQzLjM4MiAyNTAuMzU4IEMtMzUyLjcyNyAyNzguNjQ0IC0zNTMuMjI0IDMwOS42MzggLTM0NS4wNyAzMzguMTk0IEMtMzQyLjcxIDM0Ni42NTYgLTM0Mi4yODMgMzU0LjYwOSAtMzQ0LjI1NyAzNjMuMTk0IEMtMzQ1LjI3MSAzNjcuNjQ1IC0zNDUuNTE1IDM3Mi4wMTcgLTM0NS41NyAzNzYuNTY5IEMtMzQ1LjU4NiAzNzcuODgyIC0zNDUuNjAzIDM3OS4xOTYgLTM0NS42MiAzODAuNTQ5IEMtMzQ1LjE0NSAzODUuNTYzIC0zNDMuODUzIDM4OS4yMDggLTM0MC44MzEgMzkzLjMyMiBDLTMzOC4xMDcgMzk1LjE1NCAtMzM1Ljc1OCAzOTQuNDI4IC0zMzIuNjQ4IDM5My45MzIgQy0zMjAuNjA1IDM5MS4xNTcgLTMxMy45NDQgMzgwLjY2MyAtMzA2Ljc3MyAzNzEuMzMgQy0zMDEuNTI3IDM2NC41ODQgLTMwMS41MjcgMzY0LjU4NCAtMjk3LjEzMiAzNjMuODgxIEMtMjk0LjI1NyAzNjQuMzgxIC0yOTQuMjU3IDM2NC4zODEgLTI5Mi4zODIgMzY1LjQ0NCBDLTI5MC4xNDkgMzY5LjI4OSAtMjkxLjE0MSAzNzMuNTg0IC0yOTEuNzU3IDM3Ny44MTkgQy0yOTIuMjU3IDM4MS4zODEgLTI5Mi4yNTcgMzgxLjM4MSAtMjkyLjAwNyAzODUuMTk0IEMtMjkxLjkxNSAzODguODc1IC0yOTIuOTgzIDM5MC45NjkgLTI5NC44MiAzOTQuMTMxIEMtMjk3LjEzNCAzOTguMjk1IC0yOTcuMzkgNDAwLjYzMyAtMjk2LjYzMiA0MDUuMzE5IEMtMjk1LjcyMiA0MTEuNjgyIC0yOTcuNzQ4IDQxNC44NjkgLTMwMS40OTUgNDE5LjkwOCBDLTMwNC44NTMgNDI0LjYyMiAtMzA1LjQxMiA0MjguMjE1IC0zMDUuNDQ1IDQzMy45NDQgQy0zMDUuODE1IDQ0MC44NTEgLTMwNy44ODggNDQ1LjIzOCAtMzExLjY2MyA0NTAuOTU1IEMtMzE0LjI5NSA0NTQuOTYxIC0zMTQuMjcxIDQ1Ny44OSAtMzE0LjA5MSA0NjIuNTkgQy0zMTMuODA3IDQ3MC43OTEgLTMxNC4wMzMgNDc2LjY2NyAtMzE5LjI1NyA0ODMuMzgxIEMtMzIwLjUyIDQ4NS45MDggLTMyMC4yNDEgNDg3Ljk2NiAtMzIwLjE0MiA0OTAuNzM2IEMtMzE5Ljc4NiA1MDEuMzExIC0zMTkuNzg2IDUwMS4zMTEgLTMyMi4yNTcgNTA2LjE5NCBDLTMyNS4wMDEgNTExLjc5NyAtMzI0LjUwMiA1MTcuNDI3IC0zMjQuMTk3IDUyMy41MTkgQy0zMjMuOTg1IDUyOC45OCAtMzI0Ljk3MiA1MzIuMzI3IC0zMjcuMjU3IDUzNy4zODEgQy0zMjcuNTE1IDU0MC44MzggLTMyNy41MTUgNTQwLjgzOCAtMzI3LjM4MiA1NDQuMTk0IEMtMzI3LjE3NCA1NTAuMjE1IC0zMjcuMTc0IDU1MC4yMTUgLTMyOC4yNTcgNTUyLjM4MSBDLTMyOC4zNTMgNTU0LjA0NSAtMzI4LjM4NyA1NTUuNzE0IC0zMjguMzgyIDU1Ny4zODEgQy0zMjguMzgzIDU1Ny44MjQgLTMyOC4zODMgNTU3LjgyNCAtMzI4LjM5IDU2MC4wNjkgQy0zMjguMjU3IDU2Mi4zODEgLTMyOC4yNTcgNTYyLjM4MSAtMzI3LjI1NyA1NjQuMzgxIEMtMzI2LjkwNCA1NzAuODUyIC0zMjYuOTA0IDU3MC44NTIgLTMyOS4yNTcgNTc0LjM4MSBDLTMzMC4wMDYgNTc5LjQ1NyAtMzMwLjAwNiA1NzkuNDU3IC0zMjkuMjU3IDU4Mi4zODEgQy0zMjcuNjQ1IDU4NC4yMjggLTMyNS45OSA1ODUuNTU2IC0zMjMuOTg0IDU4Ni45NTkgQy0zMjEuMDU5IDU4OS4zNjggLTMyMC4zMzEgNTkxLjY3MiAtMzE5Ljk0NSA1OTUuMzgxIEMtMzIwLjI5OSA1OTguNzgyIC0zMjAuNjcyIDYwMC4xNCAtMzIzLjI1NyA2MDIuMzgxIEMtMzI3LjkyNSA2MDIuODEzIC0zMzEuMDM2IDYwMS44ODMgLTMzNS4yNTcgNTk5Ljk0NCBDLTM0Ny4yMjUgNTk0LjQ3NCAtMzY2LjEzNiA1OTMuNjU0IC0zNzguNzQ1IDU5Ny40OTggQy0zODIuMTMyIDU5OC44ODEgLTM4Mi4xMzIgNTk4Ljg4MSAtMzg0Ljg3NCA2MDAuMjg3IEMtMzg3LjU3OCA2MDEuNTI4IC0zODkuMzE2IDYwMS43NCAtMzkyLjI1NyA2MDEuMzgxIEMtMzk0LjI1NyA1OTkuMzgxIC0zOTQuMjU3IDU5OS4zODEgLTM5NC44MiA1OTUuNzU2IEMtMzk0Ljc2OSA1OTEuNzgzIC0zOTMuNTEzIDU5MC4yMjIgLTM5MC43NTcgNTg3LjQ0NCBDLTM4Ny44MjggNTg0LjQ1NiAtMzg2Ljc0MiA1ODIuNzMxIC0zODYuNjk1IDU3OC41MDYgQy0zODYuODY1IDU3NS4zNDIgLTM4Ni45NDUgNTc0LjY5NCAtMzg5LjI1NyA1NzIuMzgxIEMtMzg4LjcxNCA1NjYuMjk0IC0zODguNzE0IDU2Ni4yOTQgLTM4Ny4yNTcgNTYzLjM4MSBDLTM4Ny4wODkgNTYxLjM5MyAtMzg3LjA4OSA1NjEuMzkzIC0zODcuMDcgNTU5LjA2OSBDLTM4Ny4wNTUgNTU4LjMwOSAtMzg3LjA0MSA1NTcuNTUgLTM4Ny4wMjcgNTU2Ljc2OCBDLTM4Ny4yNTcgNTU0LjM4MSAtMzg3LjI1NyA1NTQuMzgxIC0zODguMjY5IDU1MS45NzEgQy0zODkuNDQ4IDU0OC44OCAtMzg5LjM4OSA1NDYuNTQ5IC0zODkuMjU3IDU0My4yNTYgQy0zODkuMDM2IDUzNy43MTMgLTM4OS4wMzYgNTM3LjcxMyAtMzkxLjI1NyA1MzQuMzgxIEMtMzkxLjQzNiA1MzIuMDA4IC0zOTEuNDM2IDUzMi4wMDggLTM5MS4zNDcgNTI5LjIzMyBDLTM5MS4zMjcgNTI4LjIyNyAtMzkxLjMwNyA1MjcuMjIyIC0zOTEuMjg2IDUyNi4xODYgQy0zOTEuMjI1IDUyNC4wNzQgLTM5MS4xNiA1MjEuOTYyIC0zOTEuMDkxIDUxOS44NSBDLTM5MC45ODYgNTE0LjE5NyAtMzkxLjE2OSA1MTEuMTk1IC0zOTQuMjU3IDUwNi4zODEgQy0zOTQuNjQgNTAyLjYxMyAtMzk0LjMyNiA0OTguODM4IC0zOTQuMTQgNDk1LjA2MyBDLTM5My45NTEgNDg4LjgwMiAtMzk1LjM3OSA0ODUuMDY0IC0zOTkuMDA3IDQ3OS44ODEgQy00MDAuNjY3IDQ3Ni41NjEgLTQwMC4wMDcgNDc0Ljk5NSAtMzk5LjI1NyA0NzEuMzgxIEMtMzk4LjUwMyA0NjMuNzM1IC0zOTkuODE0IDQ1Ny4yNjcgLTQwMy4yNTcgNDUwLjM4MSBDLTQwNC4xNjUgNDQ5LjQzMiAtNDA1LjA3MiA0NDguNDg0IC00MDYuMDA3IDQ0Ny41MDYgQy00MDkuMTMgNDQzLjE2OCAtNDA4LjM5MSA0MzkuODQ4IC00MDguMTgzIDQzNC42NDMgQy00MDguMzE2IDQyOC44MDEgLTQxMC41MTIgNDI0LjMgLTQxNC40MDUgNDIwLjAxOCBDLTQxNi43MjcgNDE2LjcxMiAtNDE2LjUwOSA0MTUuMTU3IC00MTYuMTMyIDQxMS4xOTQgQy00MTUuODg5IDQwNC44NTYgLTQxNy4zODkgNDAxLjgzOSAtNDIwLjkxNyAzOTYuNzI1IEMtNDI0LjAyNCAzOTEuMjkxIC00MjIuMjU5IDM4NS4yNDkgLTQyMS4yNTcgMzc5LjM4MSBDLTQyMS41ODcgMzc4LjcyMSAtNDIxLjkxNyAzNzguMDYxIC00MjIuMjU3IDM3Ny4zODEgQy00MjIuNDA0IDM3NS41NzMgLTQyMi40NzggMzczLjc1OCAtNDIyLjUwNyAzNzEuOTQ0IEMtNDIyLjUyIDM3MS40NTkgLTQyMi41MiAzNzEuNDU5IC00MjIuNTg1IDM2OS4wMSBDLTQyMi4yNTcgMzY2LjM4MSAtNDIyLjI1NyAzNjYuMzgxIC00MjAuODkgMzY0LjUyOSBDLTQxOS4yNTcgMzYzLjM4MSAtNDE5LjI1NyAzNjMuMzgxIC00MTYuODgyIDM2My40NDQgQy00MTEuMTQgMzY1LjQ5NCAtNDA3Ljc3IDM2OS45OTEgLTQwNC4yNTcgMzc0Ljc1NiBDLTM5MS44MDkgMzkxLjQwNSAtMzkxLjgwOSAzOTEuNDA1IC0zODEuMjU3IDM5NC4zODEgQy0zNzcuNzU3IDM5NC44MTkgLTM3Ny43NTcgMzk0LjgxOSAtMzc0LjI1NyAzOTQuMzgxIEMtMzcwLjc4NCAzOTEuNjYzIC0zNjkuMDMxIDM4OS42ODQgLTM2OC4yNTcgMzg1LjM4MSBDLTM2OC4wMzggMzgyLjIxNyAtMzY4LjA2NyAzNzkuMDUyIC0zNjguMDcgMzc1Ljg4MSBDLTM2OC4wNjkgMzc1LjQzMyAtMzY4LjA2OSAzNzUuNDMzIC0zNjguMDY4IDM3My4xNjMgQy0zNjguMTE0IDM2Ny4zNiAtMzY4LjU0NyAzNjEuODYyIC0zNjkuODIgMzU2LjE4MiBDLTM3MS4xNDIgMzQ3LjcxNiAtMzY5LjU0NCAzNDAuNDUxIC0zNjcuMzIgMzMyLjI1NiBDLTM2Ni43NjYgMzMwLjE3MSAtMzY2LjIxNSAzMjguMDg1IC0zNjUuNjY3IDMyNS45OTggQy0zNjUuNDIxIDMyNS4wODcgLTM2NS4xNzUgMzI0LjE3NSAtMzY0LjkyMSAzMjMuMjM2IEMtMzU2LjcwOCAyODcuOTM5IC0zNjYuOTkyIDI1MS4xNDcgLTM4NC44MiAyMjAuNzU2IEMtMzk0LjUwNSAyMDQuMjE5IC00MDAuMDY0IDE4Ny44MDcgLTQwNS4yNTcgMTY5LjM4MSBDLTQxMS44ODUgMTQ1LjkxNiAtNDIwLjczNiAxMjQuNDY5IC00MzYuMjU3IDEwNS4zODEgQy00MzYuOTAzIDEwNC41NyAtNDM3LjU0OSAxMDMuNzU5IC00MzguMjE0IDEwMi45MjQgQy00NDcuMTIgOTIuMjc3IC00NjAuMTkzIDgzLjAxNSAtNDc0LjI1NyA4MS4zODEgQy00ODYuOTAzIDgwLjI5MSAtNDk3LjE5NSA4MS45NDkgLTUwOC45NzUgODYuNTA4IEMtNTEyLjkzMSA4OC4wMjIgLTUxNi45MzYgODkuMzg5IC01MjAuOTQ1IDkwLjc1NiBDLTUyMS42NzUgOTEuMDE5IC01MjIuNDA1IDkxLjI4MSAtNTIzLjE1OCA5MS41NTEgQy01MjcuNzIzIDkzLjEyNiAtNTMxLjQyOCA5My42NDcgLTUzNi4yNTcgOTMuMzgxIEMtNTM2LjI1NyA5Mi43MjEgLTUzNi4yNTcgOTIuMDYxIC01MzYuMjU3IDkxLjM4MSBDLTUzNi43NiA5MS4zNzQgLTUzNi43NiA5MS4zNzQgLTUzOS4zMDggOTEuMzM4IEMtNTY3LjQ0NSA5MC41NDkgLTU4Ny44NjcgNzguOTg1IC02MDguMjU3IDYwLjM4MSBDLTYwNy45MjcgNTkuNzIxIC02MDcuNTk3IDU5LjA2MSAtNjA3LjI1NyA1OC4zODEgQy02MDYuODE5IDU4Ljc4MiAtNjA2LjM4IDU5LjE4MyAtNjA1LjkyOSA1OS41OTYgQy01ODcuNjY0IDc1Ljk2OCAtNTY4Ljg3IDg3LjI2NiAtNTQzLjY5NSA4Ny4wNjkgQy01NDIuOTk2IDg3LjA2OCAtNTQyLjI5OCA4Ny4wNjYgLTU0MS41NzkgODcuMDY1IEMtNTI5LjA0OSA4Ni45OTQgLTUxOC42MjIgODQuNjc3IC01MDcuMjU3IDc5LjM4MSBDLTUwNS44MjMgNzguNzUgLTUwNC4zODYgNzguMTIyIC01MDIuOTQ4IDc3LjQ5OCBDLTUwMC45MTYgNzYuNjEzIC00OTguODg2IDc1LjcyNCAtNDk2Ljg2NSA3NC44MSBDLTQ5MC44MzIgNzIuMDk4IC00ODQuNjQgNzAuMTE3IC00NzguMjU3IDY4LjM4MSBDLTQ3Ny42NiA2OC4yMDYgLTQ3Ny4wNjMgNjguMDMxIC00NzYuNDQ4IDY3Ljg1MSBDLTQ2Mi45OTggNjQuOTY5IC00NDYuNjgzIDY2LjQ2OSAtNDMzLjY3OCA3MC42MjcgQy00MjguMTYxIDcyLjM0NSAtNDIyLjU3NSA3My44MzkgLTQxNy4wMDcgNzUuMzgxIEMtNDE1Ljc1MyA3NS43MzEgLTQxNC40OTggNzYuMDgxIC00MTMuMjA2IDc2LjQ0MiBDLTM4NS42NyA4NC4wNCAtMzU4LjY1OSA4Ni44MTEgLTMzMC4yNTcgODIuMzgxIEMtMzI5LjY3NiA4Mi4yOTUgLTMyOS42NzYgODIuMjk1IC0zMjYuNzM4IDgxLjg2MiBDLTMxNy4yMDUgODAuMjAzIC0zMDguMDgyIDc3LjI5MSAtMjk4Ljg4MiA3NC4zMzggQy0yNjguMzU5IDY0LjYwMyAtMjQyLjY4OCA2NC45OTEgLTIxNC4xMTMgNzkuNDY3IEMtMjEyLjc0NCA4MC4xNzYgLTIxMS4zNzYgODAuODg2IC0yMTAuMDA5IDgxLjU5NyBDLTE5Ny40MzcgODguMDkxIC0xODYuODgzIDkwLjcxMSAtMTcyLjY5NSA5MC44MTkgQy0xNzEuNTcxIDkwLjgyOSAtMTcwLjQ0NyA5MC44MzkgLTE2OS4yODkgOTAuODUgQy0xMzkuNjMyIDkwLjUzOCAtMTE2LjEyMSA3My4wNSAtOTQuNzM4IDU0LjMwNyBDLTg2LjAwMSA0Ni42NTcgLTc2Ljg3MSAzOS44OTIgLTY3LjI1NyAzMy4zODEgQy02Ni42NDkgMzIuOTYyIC02Ni4wNCAzMi41NDMgLTY1LjQxMyAzMi4xMTEgQy00NC41OTggMTcuODA2IC0yMi44MzMgMTAuMjA4IDIuNDkzIDEwLjE5NCBDMy41OTYgMTAuMTgxIDQuNyAxMC4xNjkgNS44MzcgMTAuMTU2IEMxNi42NTIgMTAuMTM3IDI2LjY4NyAxMS43ODkgMzYuOTkzIDE1LjAwNiBDMzcuNzUgMTUuMjM1IDM4LjUwNiAxNS40NjUgMzkuMjg2IDE1LjcwMSBDNDEuMTA3IDE2LjI1NSA0Mi45MjUgMTYuODE3IDQ0Ljc0MyAxNy4zODEgQzQ0Ljc0MyAxOC4wNDEgNDQuNzQzIDE4LjcwMSA0NC43NDMgMTkuMzgxIEM0NS4yNyAxOS40ODcgNDUuNzk3IDE5LjU5MiA0Ni4zNDEgMTkuNzAxIEM1OC4wMTggMjMuMDA1IDY3LjAxNiAzMC4zMjMgNzUuNzQzIDM4LjM4MSBDNzYuMTI0IDM4LjcxIDc2LjEyNCAzOC43MSA3OC4wNTIgNDAuMzczIEM4Ni42MzcgNDguMTcyIDkxLjU2OSA1OS4yMjQgOTUuNzM1IDY5Ljg1OCBDOTYuNjMzIDcyLjEwNSA5Ny42MjYgNzQuMjM3IDk4Ljc0MyA3Ni4zODEgQzk4LjAzNyA2OS4zMjIgOTYuOTYxIDYyLjM2OSA5NS43NDMgNTUuMzgxIEM5NS4wODMgNTUuMzgxIDk0LjQyMyA1NS4zODEgOTMuNzQzIDU1LjM4MSBDOTMuMjQ4IDU0LjI4OCA5Mi43NTMgNTMuMTk1IDkyLjI0MyA1Mi4wNjkgQzg5Ljg2MyA0Ny4yMyA4Ni42NjcgNDMuMTMgODMuMzUyIDM4Ljg5NyBDODEuNzQzIDM2LjM4MSA4MS43NDMgMzYuMzgxIDgxLjc0MyAzMi4zODEgQzc1LjQxOCAyNC42MjcgNjYuNDMxIDE5Ljk3MSA1Ny43NDMgMTUuMzgxIEM1Ny4wMzUgMTQuOTgxIDU2LjMyOCAxNC41ODIgNTUuNTk4IDE0LjE3IEMzOC43MzIgNC45ODQgMTkuOTcgMy4zMjcgMS4xOCAyLjgxOSBDLTAuMzIgMi43NzUgLTEuODIxIDIuNzMyIC0zLjMyMiAyLjY4OCBDLTYuOTY3IDIuNTgyIC0xMC42MTIgMi40OCAtMTQuMjU3IDIuMzgxIEMtMTAuNjM4IC0xLjIzOCAtNC45MDIgMC4wMDIgMCAwIFogIiBmaWxsPSIjQ0E3MDc5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDQuMjU3MDQ5NTYwNTQ2OSw0Mi42MTg5NTc1MTk1MzEyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzExLjU3OCA5Ljg0OCAyMS4wNTQgMjAuOTE4IDMwLjA4MiAzMy4wOTQgQzQyLjExNyA0OS4yODIgNTUuMzI1IDY0LjYyIDc2IDY5IEM5OC43NzUgNzIuMTE4IDExOS4xNDggNjUuMzcxIDEzNy40MjYgNTEuNzU4IEMxNDQuMjY4IDQ2LjU0IDE1MC45MjIgNDEuMTE4IDE1Ny40MzggMzUuNSBDMTg1LjczNyAxMS4xODIgMjE4LjM1MyAtOS4wNjggMjU2LjYzNyAtNy43NTggQzI1OC43MzIgLTcuNjg4IDI2MC44MjcgLTcuNjMzIDI2Mi45MjIgLTcuNTggQzI4MC40NDEgLTcuMDY3IDI5Ny4yNDkgLTMuOTg0IDMxMyA0IEMzMTQuMDE2IDQuNTAzIDMxNS4wMzIgNS4wMDUgMzE2LjA3OCA1LjUyMyBDMzI1Ljc3OSAxMC41MDkgMzM0LjQgMTYuMjAxIDM0MSAyNSBDMzQwLjM0IDI1IDMzOS42OCAyNSAzMzkgMjUgQzMzOS41MzEgMjUuNzk3IDM0MC4wNjIgMjYuNTkzIDM0MC42MDkgMjcuNDE0IEMzNDIuNzQgMzAuNjA5IDM0NC44NyAzMy44MDUgMzQ3IDM3IEMzNDcuMzc0IDM3LjUzIDM0Ny4zNzQgMzcuNTMgMzQ5LjI2NiA0MC4yMTEgQzM1MSA0MyAzNTEgNDMgMzUxIDQ2IEMzNTEuNjYgNDYgMzUyLjMyIDQ2IDM1MyA0NiBDMzU0Ljg3NiA1Mi45NzEgMzU2LjY1IDU5Ljc2OCAzNTcgNjcgQzM1Ni4zNCA2Ny42NiAzNTUuNjggNjguMzIgMzU1IDY5IEMzNTQuODI0IDY4LjQ5OCAzNTQuODI0IDY4LjQ5OCAzNTMuOTM0IDY1Ljk1NyBDMzQ5LjA0IDUyLjI3NSAzNDMuNTA0IDQwLjM0NCAzMzMgMzAgQzMzMi4zMDEgMjkuMzAzIDMzMS42MDMgMjguNjA1IDMzMC44ODMgMjcuODg3IEMzMjIuNTI5IDIwLjAwOCAzMTIuNTk1IDE0LjMxIDMwMiAxMCBDMzAyIDkuMzQgMzAyIDguNjggMzAyIDggQzMwMS4zMSA3Ljg5IDMwMC42MjEgNy43ODEgMjk5LjkxIDcuNjY4IEMyOTQuNTQyIDYuNzYyIDI4OS41MzIgNS42ODEgMjg0LjQ2MSAzLjY4NCBDMjc2LjU4OSAxLjQ5NyAyNjguMjI1IDEuODE3IDI2MC4xMjUgMS44MTIgQzI1OS4wMTggMS44IDI1Ny45MSAxLjc4OCAyNTYuNzcgMS43NzUgQzI0OS42MTYgMS43NjMgMjQyLjk4MiAyLjQ2MyAyMzYgNCBDMjM0Ljc4MyA0LjI0OSAyMzMuNTY2IDQuNDk4IDIzMi4zMTIgNC43NTQgQzIxNi44NTUgOC41MjcgMjAyLjg1NCAxNS42OSAxOTAgMjUgQzE4OC44NSAyNS44MDQgMTg3LjY5OSAyNi42MDYgMTg2LjU0NyAyNy40MDYgQzE3Ny45MjEgMzMuNDMxIDE2OS43MDIgMzkuODQ3IDE2MS44MDUgNDYuODA5IEMxMzUuMzE0IDcwLjA4MyAxMTAuMTE2IDgzLjY1OCA3NC4xNiA4Mi4yMzQgQzYyLjgwNiA4MS4zOTQgNTIuOTYxIDc2LjIzNyA0My4wMTYgNzEuMDU5IEMxMS4xIDU0LjUxNiAtMTUuNzY4IDU4LjE5OCAtNDkuMjY2IDY4LjA2MiBDLTkxLjAxMSA4MC4yNDggLTEyOS4yNDQgNzYuNzE4IC0xNzAuMjUgNjMuNzUgQy0xNzIuMTY1IDYzLjE2MSAtMTc0LjA4MSA2Mi41NzcgLTE3NiA2MiBDLTE3Ni45NjcgNjEuNzAxIC0xNzcuOTM0IDYxLjQwMiAtMTc4LjkzIDYxLjA5NCBDLTE4Ny4xNSA1OC45MjMgLTE5NS4xNTQgNTguNjg3IC0yMDMuNjI1IDU4LjYyNSBDLTIwNC4xOTEgNTguNjE4IC0yMDQuMTkxIDU4LjYxOCAtMjA3LjA1NSA1OC41ODMgQy0yMTguMDE4IDU4LjY0NCAtMjI3LjQ1MiA2MS4xMjQgLTIzNy40NTcgNjUuNDczIEMtMjQyLjAwNCA2Ny40MzMgLTI0Ni41OTIgNjkuMjgyIC0yNTEuMTg4IDcxLjEyNSBDLTI1Mi4wMTkgNzEuNDYyIC0yNTIuODUgNzEuNzk4IC0yNTMuNzA3IDcyLjE0NSBDLTI1NS4zNDYgNzIuODAzIC0yNTYuOTg5IDczLjQ0OSAtMjU4LjYzNyA3NC4wODUgQy0yNjAuMTIzIDc0LjY2IC0yNjEuNiA3NS4yNiAtMjYzLjA2MiA3NS44OTQgQy0yNjkuNzQxIDc4LjU0NyAtMjc2LjU0NiA3OC40OSAtMjgzLjYzNyA3OC40NDYgQy0yODUuNzMzIDc4LjQzOCAtMjg3LjgyNiA3OC40NjYgLTI4OS45MjIgNzguNDk4IEMtMzE1LjMzNiA3OC42MzQgLTMzNC40ODIgNjQuMzM0IC0zNTIuMTQyIDQ3LjUyMSBDLTM1Ny41NDMgNDIuMzgzIC0zNjMuMTI0IDM3LjU5MiAtMzY5IDMzIEMtMzcwLjAyNSAzMi4xOCAtMzcxLjA1IDMxLjM2IC0zNzIuMTA1IDMwLjUxNiBDLTM5OS44MTQgOC41MzcgLTQzMS4zOTIgLTMuOTg3IC00NjcgLTEgQy00NzguNDcgMC42MjkgLTQ4OS41NzQgMy45NTQgLTUwMCA5IEMtNTAwLjk2NyA5LjQyOCAtNTAxLjkzNCA5Ljg1NiAtNTAyLjkzIDEwLjI5NyBDLTUyNS4zNTMgMjAuNjY0IC01NDAuODQgMzkuMDc2IC01NDkuNTIzIDYxLjg5OCBDLTU1Ny4wMTggODIuNDQxIC01NTYuMzg2IDEwNi43MDggLTU0Ny4zOTEgMTI2LjgxMiBDLTU0My4xNjEgMTM1LjAzOCAtNTM3Ljg4NCAxNDMuMjA0IC01MzEuMjUgMTQ5LjY4OCBDLTUyNi4zNTkgMTU0LjcxNSAtNTI0LjUwOCAxNjEuMTIxIC01MjIuNjYgMTY3Ljc1NCBDLTUyMiAxNzAgLTUyMiAxNzAgLTUyMC44MTIgMTcyLjYyNSBDLTUxOS42MTIgMTc2LjEzNCAtNTE5Ljg3NSAxNzkuMzAzIC01MjAgMTgzIEMtNTIxLjMyIDE4My4zMyAtNTIyLjY0IDE4My42NiAtNTI0IDE4NCBDLTUyNC42NzEgMTgyLjIxIC01MjUuMzM2IDE4MC40MTggLTUyNiAxNzguNjI1IEMtNTI2LjM3MSAxNzcuNjI3IC01MjYuNzQyIDE3Ni42MyAtNTI3LjEyNSAxNzUuNjAyIEMtNTI4IDE3MyAtNTI4IDE3MyAtNTI4IDE3MSBDLTUyOC42MzkgMTcwLjczMiAtNTI5LjI3OSAxNzAuNDY0IC01MjkuOTM4IDE3MC4xODggQy01MzIgMTY5IC01MzIgMTY5IC01MzMgMTY2IEMtNTMzLjY2IDE2NiAtNTM0LjMyIDE2NiAtNTM1IDE2NiBDLTUzNy4wMDcgMTYyLjM3OSAtNTM5LjAwNCAxNTguNzUyIC01NDEgMTU1LjEyNSBDLTU0MS4yODYgMTU0LjYwOSAtNTQxLjI4NiAxNTQuNjA5IC01NDIuNzM0IDE1MS45OTYgQy01NDMuMjc2IDE1MS4wMSAtNTQzLjgxNyAxNTAuMDI0IC01NDQuMzc1IDE0OS4wMDggQy01NDQuODc4IDE0OC4wOTcgLTU0NS4zOCAxNDcuMTg1IC01NDUuODk4IDE0Ni4yNDcgQy01NDcgMTQ0IC01NDcgMTQ0IC01NDcgMTQyIEMtNTQ3LjY2IDE0MiAtNTQ4LjMyIDE0MiAtNTQ5IDE0MiBDLTU2MC40MDMgMTE1LjQ3NyAtNTYzLjA4NyA4OS4zNjggLTU1NyA2MSBDLTU2MCA2MyAtNTYwIDYzIC01NjIgNjYgQy01NjEuNTIyIDYwLjAyMSAtNTYwLjI3NyA1NS42MDUgLTU1Ny41IDUwLjMxMiBDLTU1Ny4xNDMgNDkuNjIxIC01NTYuNzg1IDQ4LjkzIC01NTYuNDE3IDQ4LjIxOCBDLTU0My42OTcgMjQuMTc4IC01MjIuMTA5IDQuODIyIC00OTUuOTQzIC0zLjY2NyBDLTQ5My43MTkgLTQuMzMgLTQ5MS40ODggLTQuOTUzIC00ODkuMjUgLTUuNTYyIEMtNDg4LjUxNSAtNS43NzEgLTQ4Ny43OCAtNS45NzkgLTQ4Ny4wMjMgLTYuMTkzIEMtNDc2LjI1NCAtOS4xNjUgLTQ2Ni4wNTYgLTEwLjM2MyAtNDU0Ljg3NSAtMTAuMzEyIEMtNDU0LjIzNSAtMTAuMzEgLTQ1NC4yMzUgLTEwLjMxIC00NTAuOTk4IC0xMC4yOTggQy00MTEuODA5IC05LjgxNCAtMzgwLjcxNyAxMC4xMDIgLTM1Mi41MzEgMzUuNzQ2IEMtMzQ5LjAxMiAzOC44OCAtMzQ1LjM3NyA0MS44NTYgLTM0MS43MDcgNDQuODEyIEMtMzM5Ljk3OSA0Ni4yMDkgLTMzOC4yNjcgNDcuNjI0IC0zMzYuNTc0IDQ5LjA2MiBDLTMyNi41ODggNTcuNDMxIC0zMTUuNjQ3IDYzLjY2NCAtMzAzIDY3IEMtMzAyLjI2NSA2Ny4xOTYgLTMwMS41MyA2Ny4zOTIgLTMwMC43NzMgNjcuNTk0IEMtMjk2LjU4MSA2OC4yMDggLTI5Mi40MTggNjguMTA0IC0yODguMTg4IDY4LjA2MiBDLTI4Ny4zMDQgNjguMDU4IC0yODYuNDIgNjguMDUzIC0yODUuNTEgNjguMDQ5IEMtMjgzLjM0IDY4LjAzNyAtMjgxLjE3IDY4LjAxOSAtMjc5IDY4IEMtMjc5IDY3LjM0IC0yNzkgNjYuNjggLTI3OSA2NiBDLTI3OC4xNzggNjUuNzY5IC0yNzcuMzU1IDY1LjUzOSAtMjc2LjUwOCA2NS4zMDEgQy0yNTUuMjExIDU5LjA3OSAtMjQxLjk3NiA0Ni4zNjUgLTIyOC44MTggMjguOTEyIEMtMjI0LjY2MSAyMy40NDggLTIyMC4xMTggMTguNDA3IC0yMTUuMzc4IDEzLjQ0NSBDLTIxNC4wMjUgMTIuMDI2IC0yMTIuNjg4IDEwLjU5MSAtMjExLjM1MiA5LjE1NiBDLTE1Ny41ODQgLTQ2Ljk3NiAtNTguODYxIC00OC4zMDkgMCAwIFogIiBmaWxsPSIjRjRCMkI1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1ODcsNTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjM3NSAyLjg1MSA2LjYzOSA1LjgwNSA5Ljg2NyA4LjgyIEMyOC43MzQgMjYuMzYgNDcuNzk2IDM4LjYxMyA3NC4xMTcgMzkuNzU4IEM3NS4wNDQgMzkuODAxIDc1Ljk3MSAzOS44NDQgNzYuOTI2IDM5Ljg4OSBDNzkuMTk4IDM5Ljk5NCA4MS40NyA0MC4wOTYgODMuNzQyIDQwLjE5NSBDNzkuNjczIDQyLjkwOCA3Ni41MjMgNDIuNTQgNzEuNzQyIDQyLjUwOCBDNzAuODgzIDQyLjUwMyA3MC4wMjQgNDIuNDk4IDY5LjEzOCA0Mi40OTMgQzYyLjU5NiA0Mi4zNzMgNTYuODgyIDQxLjU0NSA1MC43NDIgMzkuMTk1IEM0OS43ODMgMzguODU1IDQ4LjgyNCAzOC41MTUgNDcuODM2IDM4LjE2NCBDMzIuMzg3IDMyLjI3MSAyMC4yNzYgMjEuMjU0IDguMzA1IDEwLjE5NSBDMi42MTIgNC45ODEgLTMuMzU0IDAuMjAxIC05LjQ5OSAtNC40NjUgQy0xMC42MyAtNS4zMjcgLTExLjc1NiAtNi4xOTQgLTEyLjg3NiAtNy4wNyBDLTI3LjU5MyAtMTguNTU2IC00NS4wOTYgLTI4LjI0NCAtNjMuMjU4IC0zMi44MDUgQy02NC40NyAtMzMuMTE5IC02NS42ODEgLTMzLjQzNCAtNjYuOTMgLTMzLjc1OCBDLTkwLjEwMiAtMzkuMTAyIC0xMTcuNjM0IC0zNy44MzcgLTEzOS4zMTkgLTI3LjcwNiBDLTE0MS41MDcgLTI2LjY4OSAtMTQzLjczNyAtMjUuODY3IC0xNDYuMDA4IC0yNS4wNTUgQy0xNjguNzI4IC0xNi4wMjMgLTE4Ny41MjEgMi43OTUgLTE5Ny40NDMgMjQuOTUxIEMtMTk4Ljc2MyAyOC4wMTQgLTIwMC4wMjcgMzEuMDk1IC0yMDEuMjU4IDM0LjE5NSBDLTIwMC45MjggMzQuNTI1IC0yMDAuNTk4IDM0Ljg1NSAtMjAwLjI1OCAzNS4xOTUgQy0xOTkuNzYzIDM1LjAzIC0xOTkuNzYzIDM1LjAzIC0xOTcuMjU4IDM0LjE5NSBDLTE5Ny4zMTggMzQuNzkgLTE5Ny4zNzkgMzUuMzg0IC0xOTcuNDQxIDM1Ljk5NiBDLTE5Ny42MjEgMzcuNzcyIC0xOTcuNzk2IDM5LjU0OCAtMTk3Ljk2OSA0MS4zMjQgQy0xOTguMTQ0IDQzLjA2MyAtMTk4LjMzMyA0NC44MDEgLTE5OC41NDcgNDYuNTM1IEMtMjAxLjAxNSA2OC4yOSAtMTk5LjMzIDg5LjIxIC0xOTAuNDMgMTA5LjMyNCBDLTE4OS4yNTggMTEyLjE5NSAtMTg5LjI1OCAxMTIuMTk1IC0xODkuMjU4IDExNS4xOTUgQy0xODguNTk4IDExNS4xOTUgLTE4Ny45MzggMTE1LjE5NSAtMTg3LjI1OCAxMTUuMTk1IEMtMTg1LjQ0MiAxMTguNjMxIC0xODMuNjMxIDEyMi4wNjkgLTE4MS44MiAxMjUuNTA4IEMtMTgxLjMwNCAxMjYuNDg0IC0xODAuNzg4IDEyNy40NjEgLTE4MC4yNTYgMTI4LjQ2NyBDLTE3OS43NjMgMTI5LjQwNSAtMTc5LjI3IDEzMC4zNDIgLTE3OC43NjIgMTMxLjMwOSBDLTE3OC4zMDYgMTMyLjE3MyAtMTc3Ljg1MSAxMzMuMDM3IC0xNzcuMzgxIDEzMy45MjcgQy0xNzYuMjU4IDEzNi4xOTUgLTE3Ni4yNTggMTM2LjE5NSAtMTc1LjI1OCAxMzkuMTk1IEMtMTc0LjU5OCAxMzkuMTk1IC0xNzMuOTM4IDEzOS4xOTUgLTE3My4yNTggMTM5LjE5NSBDLTE2Ny45MTkgMTQzLjgwMiAtMTY1LjQ5MyAxNDkuNjYyIC0xNjMuMjU4IDE1Ni4xOTUgQy0xNjIuMjY4IDE1Ni4xOTUgLTE2MS4yNzggMTU2LjE5NSAtMTYwLjI1OCAxNTYuMTk1IEMtMTYxLjIwNSAxNDkuNDA5IC0xNjIuMjYyIDE0My40MTggLTE2NS4yNTggMTM3LjE5NSBDLTE2NS45MzIgMTM1LjQ5IC0xNjYuNTk5IDEzMy43ODEgLTE2Ny4yNTggMTMyLjA3IEMtMTY5LjQwNyAxMjYuNzExIC0xNzEuNTc4IDEyMi44NTEgLTE3NS43NDIgMTE4LjgxMiBDLTE5MS42NzggMTAxLjgwOSAtMTk2LjM0NyA4MC4yMTEgLTE5NS42MzcgNTcuNjEzIEMtMTk1LjIzNyA1MC4zOTggLTE5My43NTMgNDQuMDAzIC0xOTEuMjU4IDM3LjE5NSBDLTE5MS4wMTEgMzYuNTA3IC0xOTAuNzY0IDM1LjgyIC0xOTAuNTEgMzUuMTExIEMtMTgxLjE1MiA5LjQwMyAtMTYzLjQgLTguMzU0IC0xMzguNzM0IC0xOS45NDUgQy0xMTEuOTgzIC0zMS42NDggLTgxLjczOCAtMzIuMjMyIC01NC40NjMgLTIyLjA2OSBDLTM1LjAyMSAtMTQuNDI2IC0xOC40MDUgLTIuODMgLTIuNzgyIDEwLjg2NCBDLTEuMjcyIDEyLjE4MyAwLjI1MyAxMy40ODQgMS43NzcgMTQuNzg1IEMyLjY5NCAxNS41ODEgMy42MSAxNi4zNzYgNC41NTUgMTcuMTk1IEM0Ljk2IDE3LjU0NiA0Ljk2IDE3LjU0NiA3LjAxMiAxOS4zMiBDOC43NDIgMjEuMTk1IDguNzQyIDIxLjE5NSA4Ljc0MiAyNC4xOTUgQzkuMzA3IDI0LjQzOSA5Ljg3MSAyNC42ODMgMTAuNDUzIDI0LjkzNCBDMTMuMTY5IDI2LjQzMSAxNS4xMTUgMjguMjUyIDE3LjM2NyAzMC4zODMgQzMzLjgyNCA0NS4zNTQgNTMuMTI0IDUzLjM4NSA3NS4zMzUgNTMuODY5IEM4MC41NTEgNTQuMDA0IDgwLjU1MSA1NC4wMDQgODIuNzQyIDU2LjE5NSBDODIuNzQyIDU2Ljg1NSA4Mi43NDIgNTcuNTE1IDgyLjc0MiA1OC4xOTUgQzc5LjAyOCA1OS4zMTEgNzUuMzUxIDU5LjUwOCA3MS40OTIgNTkuNzU4IEM3MC4yMjkgNTkuODQyIDY4Ljk2NiA1OS45MjUgNjcuNjY0IDYwLjAxMiBDNjYuNyA2MC4wNzIgNjUuNzM2IDYwLjEzMyA2NC43NDIgNjAuMTk1IEM2NS43OSA2MC4zMjggNjYuODM4IDYwLjQ2MSA2Ny45MTggNjAuNTk4IEM2OS4yOTcgNjAuNzc2IDcwLjY3NiA2MC45NTQgNzIuMDU1IDYxLjEzMyBDNzIuNzQ1IDYxLjIyIDczLjQzNSA2MS4zMDcgNzQuMTQ2IDYxLjM5NiBDNzcuMTQ0IDYxLjc4NyA3OS44NjcgNjIuMjM3IDgyLjc0MiA2My4xOTUgQzg0LjczNSA2My4yMTcgODQuNzM1IDYzLjIxNyA4Ni45NzMgNjMuMDc0IEM4Ny43NzUgNjMuMDI2IDg4LjU3OCA2Mi45NzggODkuNDA0IDYyLjkyOCBDODkuODIxIDYyLjkgODkuODIxIDYyLjkgOTEuOTMgNjIuNzU4IEM5Mi43NzUgNjIuNzA2IDkzLjYyIDYyLjY1MyA5NC40OSA2Mi42IEM5Ni41NzUgNjIuNDcgOTguNjU4IDYyLjMzMyAxMDAuNzQyIDYyLjE5NSBDMTAwLjc0MiA2Mi44NTUgMTAwLjc0MiA2My41MTUgMTAwLjc0MiA2NC4xOTUgQzEwMS43MzIgNjQuMTk1IDEwMi43MjIgNjQuMTk1IDEwMy43NDIgNjQuMTk1IEMxMDMuNzQyIDY0Ljg1NSAxMDMuNzQyIDY1LjUxNSAxMDMuNzQyIDY2LjE5NSBDMTA0LjczMiA2Ni4xOTUgMTA1LjcyMiA2Ni4xOTUgMTA2Ljc0MiA2Ni4xOTUgQzEwNi43NDIgNjYuODU1IDEwNi43NDIgNjcuNTE1IDEwNi43NDIgNjguMTk1IEMxMDcuMzI5IDY4LjQ0OSAxMDcuOTE1IDY4LjcwMyAxMDguNTIgNjguOTY1IEMxMTQuNjcgNzIuMzcgMTE4LjU3NCA3OC42OSAxMjAuNzQyIDg1LjE5NSBDMTIxLjY0MyA4OS43NDIgMTIxLjk4OSA5NC4yNTQgMTIyLjIwNyA5OC44NzUgQzEyMi4yODYgMTAwLjM3OCAxMjIuMzY0IDEwMS44OCAxMjIuNDQzIDEwMy4zODMgQzEyMi41NjIgMTA1LjcxIDEyMi42NzggMTA4LjAzNyAxMjIuNzkyIDExMC4zNjQgQzEyMy41MzggMTI1LjQ2MyAxMjUuMzQgMTQwLjI2OCAxMjcuNzQyIDE1NS4xOTUgQzEyNS43NDIgMTU0LjE5NSAxMjUuNzQyIDE1NC4xOTUgMTI1LjE0OCAxNTIuNDYxIEMxMjQuOTkxIDE1MS43MjUgMTI0LjgzNCAxNTAuOTg5IDEyNC42NzIgMTUwLjIzIEMxMjQuNDk4IDE0OS40MzEgMTI0LjMyNCAxNDguNjMxIDEyNC4xNDUgMTQ3LjgwNyBDMTIzLjk3MSAxNDYuOTY2IDEyMy43OTYgMTQ2LjEyNCAxMjMuNjE3IDE0NS4yNTggQzEyMy41MjYgMTQ0LjgzOSAxMjMuNTI2IDE0NC44MzkgMTIzLjA2NiAxNDIuNzIxIEMxMjEuNzQyIDEzNi41MzMgMTIxLjc0MiAxMzYuNTMzIDEyMS43NDIgMTM0LjE5NSBDOTEuNzkgMTM2LjY2MiA2My41NDEgMTUzLjQ2OSAzNy4yODEgMTY2Ljk2NSBDMzIuMjczIDE2OS41MjEgMjcuMjQ2IDE3MS44NTggMjIuMDQzIDE3My45OTIgQzIwLjkzNyAxNzQuNDU3IDE5LjgzMSAxNzQuOTIyIDE4LjY5MiAxNzUuNDAxIEMxNi41ODEgMTc2LjI3OSAxNC40NTYgMTc3LjEyNCAxMi4zMTYgMTc3LjkyOSBDNS4zNzggMTgwLjg0NCA1LjM3OCAxODAuODQ0IDMuNTE1IDE4NC44MDIgQzIuNzgyIDE4Ny41ODggMi4yNTQgMTkwLjM2MSAxLjc0MiAxOTMuMTk1IEMwLjA3IDE5Ni43NjggLTIuMDQ3IDE5OS45MzMgLTQuMjU4IDIwMy4xOTUgQy00LjcyMiAyMDMuOTMgLTUuMTg2IDIwNC42NjUgLTUuNjY0IDIwNS40MjIgQy0xMC4yMzcgMjEyLjIwNSAtMTYuMDk2IDIxNS4zMTYgLTIzLjgyIDIxNy42MzMgQy0yOC4wOTIgMjE4LjkyOCAtMzAuOTcgMjIxLjA5MiAtMzQuNDQxIDIyMy44MzYgQy0zOC42MjQgMjI2Ljk2NiAtNDIuNzY4IDIyNy4yNTkgLTQ3LjgyIDIyNy41NyBDLTUyLjQ2OSAyMjcuODY5IC01Ni4zMDggMjI4Ljc2OSAtNjAuNjk1IDIzMC4zMiBDLTcwLjMyOSAyMzMuNTAxIC03OC4xMzYgMjMyLjEyNyAtODcuMjU4IDIyOC4xOTUgQy04OS43MTEgMjI3Ljg2NCAtOTIuMTcxIDIyNy41NzcgLTk0LjYzMyAyMjcuMzIgQy0xMDQuNDM5IDIyNi4xMzIgLTExMC4wOTIgMjIyLjUzMiAtMTE3LjIxNSAyMTUuOTQ5IEMtMTE5LjM1MSAyMTQuMTE1IC0xMjEuNTU0IDIxMi42NzcgLTEyMy45NDUgMjExLjE5NSBDLTEzMS4yNzMgMjA2LjQxNSAtMTMzLjk1NSAyMDAuNDUzIC0xMzYuMjU4IDE5Mi4xOTUgQy0xMzYuMzgyIDE5Mi41OTcgLTEzNi4zODIgMTkyLjU5NyAtMTM3LjAwOCAxOTQuNjMzIEMtMTM4LjI1OCAxOTcuMTk1IC0xMzguMjU4IDE5Ny4xOTUgLTE0MC4yNTggMTk4LjA3IEMtMTQyLjI1OCAxOTguMTk1IC0xNDIuMjU4IDE5OC4xOTUgLTE0NC4yNTggMTk3LjE5NSBDLTE0NC45MTggMTk4Ljg0NSAtMTQ1LjU3OCAyMDAuNDk1IC0xNDYuMjU4IDIwMi4xOTUgQy0xNDkuOTkzIDIwMS42OTcgLTE1Mi4wNyAyMDEuMzIgLTE1NS4yNTggMTk5LjE5NSBDLTE1NS41MDUgMjAwLjE2NSAtMTU1Ljc1MyAyMDEuMTM0IC0xNTYuMDA4IDIwMi4xMzMgQy0xNTcuMjU4IDIwNS4xOTUgLTE1Ny4yNTggMjA1LjE5NSAtMTU5LjEzMyAyMDYuMzIgQy0xNjEuMjU4IDIwNi4xOTUgLTE2MS4yNTggMjA2LjE5NSAtMTYzLjM4MyAyMDQuNDQ1IEMtMTY1LjI1OCAyMDIuMTk1IC0xNjUuMjU4IDIwMi4xOTUgLTE2Ny4yNTggMTk5LjE5NSBDLTE2Ny43MjggMTk5LjY0IC0xNjguMTk5IDIwMC4wODUgLTE2OC42ODQgMjAwLjU0MyBDLTE2OS4zMDYgMjAxLjEwOSAtMTY5LjkyOSAyMDEuNjc1IC0xNzAuNTcgMjAyLjI1OCBDLTE3MC44NzggMjAyLjU0MiAtMTcwLjg3OCAyMDIuNTQyIC0xNzIuNDM0IDIwMy45OCBDLTE3My4wMzYgMjA0LjM4MSAtMTczLjYzOCAyMDQuNzgyIC0xNzQuMjU4IDIwNS4xOTUgQy0xNzguMjU4IDIwMy44NjIgLTE3OS4wOTYgMjAxLjcgLTE4MS4yNTggMTk4LjE5NSBDLTE4MS41ODggMTk4LjUyNSAtMTgxLjU4OCAxOTguNTI1IC0xODMuMjU4IDIwMC4xOTUgQy0xODQuMjQ4IDIwMC4xOTUgLTE4NS4yMzggMjAwLjE5NSAtMTg2LjI1OCAyMDAuMTk1IEMtMTg4LjE4OCAxOTQuOTQ1IC0xODUuOTMzIDE5MC45ODEgLTE4My44ODMgMTg2LjEzMyBDLTE4My4yMjcgMTg0LjUzOSAtMTgyLjU3MyAxODIuOTQ0IC0xODEuOTIyIDE4MS4zNDggQy0xODEuNzc1IDE4MC45OTcgLTE4MS43NzUgMTgwLjk5NyAtMTgxLjAzIDE3OS4yMjIgQy0xNzYuNjY5IDE2Ny43NzIgLTE3OC42NzEgMTU0LjAzMSAtMTgzLjM4IDE0My4wNzcgQy0xODYuMjYyIDEzNi44OTggLTE4OS44MDMgMTMxLjA2NCAtMTkzLjI1OCAxMjUuMTk1IEMtMjA4LjE5OSA5OS43NjggLTIxMy4yNzggNzAuMjA5IC0yMDYuMDQxIDQxLjMzNCBDLTE5OC40NTQgMTMuMzgyIC0xODAuNTg5IC05LjA1NCAtMTU1LjU3IC0yMy41NTUgQy0xMDEuMzE3IC01My42NSAtNDQuODI4IC0zNy4yNDkgMCAwIFogTS0xNTIuMjU4IDEzLjE5NSBDLTE2NC43NzUgMjguOTMyIC0xNzAuMjYyIDQ1LjEyMyAtMTY4LjI1OCA2NS4xOTUgQy0xNjUuODU4IDc4LjY3MSAtMTU4LjQ0NCA5MC4zMzMgLTE0Ny4yNTggOTguMTk1IEMtMTQ0LjcwNSA5OS43MzkgLTE0Mi4wOTkgMTAxLjE0NSAtMTM5LjQ0NSAxMDIuNTA4IEMtMTM4LjgxOCAxMDIuODMzIC0xMzguMTkxIDEwMy4xNTkgLTEzNy41NDUgMTAzLjQ5NSBDLTEyNi42NzQgMTA4Ljc3OSAtMTE0Ljg3MyAxMDkuODgxIC0xMDIuOTk4IDExMS4wMTIgQy0xMDEuOTQgMTExLjEyNCAtMTAwLjg4MyAxMTEuMjM2IC05OS43OTMgMTExLjM1MiBDLTk5LjMyMSAxMTEuMzk3IC05OS4zMjEgMTExLjM5NyAtOTYuOTMgMTExLjYyNyBDLTkzLjg5MiAxMTIuMjczIC05MS44MjIgMTEzLjQ3MiAtODkuMjU4IDExNS4xOTUgQy04OS41ODggMTE2LjE4NSAtODkuOTE4IDExNy4xNzUgLTkwLjI1OCAxMTguMTk1IEMtODkuNzYzIDExOC41MjUgLTg5Ljc2MyAxMTguNTI1IC04Ny4yNTggMTIwLjE5NSBDLTg2LjkyOCAxMjEuMTg1IC04Ni41OTggMTIyLjE3NSAtODYuMjU4IDEyMy4xOTUgQy04NS43MzMgMTIzLjI0NCAtODUuNzMzIDEyMy4yNDQgLTgzLjA3NCAxMjMuNDkyIEMtNzQuMDE5IDEyNC40MjEgLTY2Ljk5NSAxMjUuOTk2IC01OC45ODggMTMwLjQ2MSBDLTU0LjA4MiAxMzMuMDkyIC00OS43NTYgMTM0LjYyIC00NC4yNTggMTM1LjYzMyBDLTM1LjU4MiAxMzcuMzI3IC0yOS40NjUgMTQwLjY3NSAtMjMuNDQ1IDE0Ny4xMzMgQy0xOS4zNTMgMTUxLjUwOSAtMTQuNjY2IDE1My44NzEgLTkuMzA5IDE1Ni40NTcgQy02LjI1OCAxNTguMTk1IC02LjI1OCAxNTguMTk1IC0zLjg2MyAxNjAuOTY1IEMtMS4yNTggMTYzLjE5NSAtMS4yNTggMTYzLjE5NSAyLjQ4IDE2My4yMjMgQzcuMTY0IDE2Mi4yODQgMTEuNTMxIDE2MC41ODYgMTUuOTMgMTU4Ljc1OCBDMTYuNzkxIDE1OC40MDQgMTcuNjUzIDE1OC4wNTEgMTguNTQgMTU3LjY4NyBDMzQuODU3IDE1MC44OTcgNTAuMjggMTQzLjQwNyA2NC43NDIgMTMzLjE5NSBDNjUuMDMzIDEzMi45OTIgNjUuMDMzIDEzMi45OTIgNjYuNTA1IDEzMS45NjIgQzgzLjk4OSAxMTkuNTkyIDEwMy4yOTcgMTAxLjEyIDEwNy43NDIgNzkuMTk1IEMxMDguMTE0IDc2LjEzNCAxMDguMjYzIDczLjI0NCAxMDcuNzQyIDcwLjE5NSBDMTAyLjkzMyA2NS45MiA5Ny4xODcgNjYuMDU1IDkxLjAzOSA2Ni4wMiBDODkuNDg0IDY1Ljk5NiA4Ny45MyA2NS45NzIgODYuMzc1IDY1Ljk0NyBDODMuOTUzIDY1LjkxMyA4MS41MzIgNjUuODgzIDc5LjExIDY1Ljg2OSBDNjQuNjcyIDY1Ljc3MiA1MC43NzIgNjQuMzMzIDM3Ljk5MiA1Ny4wMDggQzM3LjI4OSA1Ni42MTkgMzYuNTg1IDU2LjIzIDM1Ljg2MSA1NS44MyBDMjQuOTg3IDQ5LjY3NCAxNS44NjQgNDEuNjc4IDYuNzQyIDMzLjE5NSBDNC4xMDQgMzAuODI5IDEuNDI2IDI4LjUxMSAtMS4yNTggMjYuMTk1IEMtMi4xNzcgMjUuMzg2IC0zLjA5NiAyNC41NzYgLTQuMDQzIDIzLjc0MiBDLTMwLjQxNSAwLjczMyAtNjAuMjA1IC0xNS42MDMgLTk2LjE3OSAtMTMuOTQ4IEMtMTE3LjI2NCAtMTIuNDkyIC0xMzcuODY4IC0yLjE2MiAtMTUyLjI1OCAxMy4xOTUgWiBNMTA1Ljc0MiA4OC4xOTUgQzEwNi43NDIgOTAuMTk1IDEwNi43NDIgOTAuMTk1IDEwNi43NDIgOTAuMTk1IFogTTEwNC43NDIgOTAuMTk1IEMxMDUuNzQyIDkyLjE5NSAxMDUuNzQyIDkyLjE5NSAxMDUuNzQyIDkyLjE5NSBaIE0xMDMuNzQyIDkyLjE5NSBDMTA0Ljc0MiA5NC4xOTUgMTA0Ljc0MiA5NC4xOTUgMTA0Ljc0MiA5NC4xOTUgWiBNMTA5Ljc0MiA5My4xOTUgQzExMC43NDIgOTUuMTk1IDExMC43NDIgOTUuMTk1IDExMC43NDIgOTUuMTk1IFogTTEwMi43NDIgOTQuMTk1IEMxMDIuNzQyIDk3LjE5NSAxMDIuNzQyIDk3LjE5NSAxMDIuNzQyIDk3LjE5NSBaIE0xMDguNzQyIDk1LjE5NSBDMTA5Ljc0MiA5Ny4xOTUgMTA5Ljc0MiA5Ny4xOTUgMTA5Ljc0MiA5Ny4xOTUgWiBNMTAwLjc0MiA5Ny4xOTUgQzEwMS43NDIgOTkuMTk1IDEwMS43NDIgOTkuMTk1IDEwMS43NDIgOTkuMTk1IFogTTEwNi43NDIgOTguMTk1IEMxMDcuNzQyIDEwMC4xOTUgMTA3Ljc0MiAxMDAuMTk1IDEwNy43NDIgMTAwLjE5NSBaIE05OC43NDIgMTAwLjE5NSBDOTkuNzQyIDEwMi4xOTUgOTkuNzQyIDEwMi4xOTUgOTkuNzQyIDEwMi4xOTUgWiBNOTYuNzQyIDEwMy4xOTUgQzk3Ljc0MiAxMDUuMTk1IDk3Ljc0MiAxMDUuMTk1IDk3Ljc0MiAxMDUuMTk1IFogTTk0Ljc0MiAxMDYuMTk1IEM5NC4wODIgMTA3LjUxNSA5My40MjIgMTA4LjgzNSA5Mi43NDIgMTEwLjE5NSBDOTMuNzMyIDEwOS41MzUgOTQuNzIyIDEwOC44NzUgOTUuNzQyIDEwOC4xOTUgQzk1LjQxMiAxMDcuNTM1IDk1LjA4MiAxMDYuODc1IDk0Ljc0MiAxMDYuMTk1IFogTTEwNS43NDIgMTA4LjE5NSBDOTcuMjcyIDExNS4wNCA4OC45ODcgMTIyLjA4MiA4MC43NDIgMTI5LjE5NSBDODQuOTA4IDEyOS4xOTUgODcuMDA1IDEyNi45NDEgOTAuMTE3IDEyNC40NDUgQzkwLjY4MiAxMjQuMDAyIDkxLjI0NiAxMjMuNTU4IDkxLjgyOCAxMjMuMTAyIEM5Mi45NDMgMTIyLjIyNSA5NC4wNTMgMTIxLjM0MiA5NS4xNTkgMTIwLjQ1NSBDOTYuNjQgMTE5LjI3NyA5OC4xNDcgMTE4LjEzMyA5OS42NTYgMTE2Ljk5MiBDMTAwIDExNi42OTYgMTAwIDExNi42OTYgMTAxLjc0MiAxMTUuMTk1IEMxMDEuNzQyIDExNC41MzUgMTAxLjc0MiAxMTMuODc1IDEwMS43NDIgMTEzLjE5NSBDMTAzLjA2MiAxMTIuNTM1IDEwNC4zODIgMTExLjg3NSAxMDUuNzQyIDExMS4xOTUgQzEwNS43NDIgMTEwLjIwNSAxMDUuNzQyIDEwOS4yMTUgMTA1Ljc0MiAxMDguMTk1IFogTTkwLjc0MiAxMTEuMTk1IEM4OS43NTIgMTEyLjE4NSA4OC43NjIgMTEzLjE3NSA4Ny43NDIgMTE0LjE5NSBDODguMDcyIDExNC44NTUgODguNDAyIDExNS41MTUgODguNzQyIDExNi4xOTUgQzg5LjczMiAxMTUuMjA1IDkwLjcyMiAxMTQuMjE1IDkxLjc0MiAxMTMuMTk1IEM5MS40MTIgMTEyLjUzNSA5MS4wODIgMTExLjg3NSA5MC43NDIgMTExLjE5NSBaIE05OS45OTIgMTI0LjE5NSBDOTkuMzkgMTI0LjY3MiA5OC43ODggMTI1LjE0OSA5OC4xNjggMTI1LjY0MSBDOTYuNjg2IDEyNi44MTcgOTUuMjEzIDEyOC4wMDUgOTMuNzQyIDEyOS4xOTUgQzk0LjA3MiAxMjkuMzYgOTQuMDcyIDEyOS4zNiA5NS43NDIgMTMwLjE5NSBDOTggMTI5LjAxOSAxMDAuMDk4IDEyNy44MDMgMTAyLjI0MiAxMjYuNDQ1IEMxMDIuODM2IDEyNi4wODQgMTAzLjQzMSAxMjUuNzIzIDEwNC4wNDMgMTI1LjM1MiBDMTA3LjAyNCAxMjMuNDk0IDEwOC43NjYgMTIyLjE1OSAxMTAuNzQyIDExOS4xOTUgQzEwNS43NTYgMTE5LjE5NSAxMDMuNjc2IDEyMS4yIDk5Ljk5MiAxMjQuMTk1IFogTTc4Ljc0MiAxMjMuMTk1IEM3Ny4xMTcgMTI1LjE5NSA3Ny4xMTcgMTI1LjE5NSA3NS43NDIgMTI3LjE5NSBDNzkuNjE3IDEyNS40NDUgNzkuNjE3IDEyNS40NDUgODAuNzQyIDEyMy4xOTUgQzgwLjA4MiAxMjMuMTk1IDc5LjQyMiAxMjMuMTk1IDc4Ljc0MiAxMjMuMTk1IFogTTg5LjExNyAxMjYuOTQ1IEM3OC4wMyAxMzYuMjcgNjUuODQ4IDE0NC4yNjQgNTMuNzQyIDE1Mi4xOTUgQzU0LjQwMiAxNTIuNTI1IDU1LjA2MiAxNTIuODU1IDU1Ljc0MiAxNTMuMTk1IEM2Ni4yNDEgMTQ3Ljk4IDc1LjY4IDE0MC4zMTUgODUuMDY5IDEzMy4zNzUgQzg2Ljc0MiAxMzIuMTk1IDg2Ljc0MiAxMzIuMTk1IDg4Ljc0MiAxMzEuMTk1IEM4OC43NDIgMTMwLjUzNSA4OC43NDIgMTI5Ljg3NSA4OC43NDIgMTI5LjE5NSBDODkuNTA1IDEyOC45NDggOTAuMjY4IDEyOC43IDkxLjA1NSAxMjguNDQ1IEM5My45NzkgMTI3LjA4NSA5NS4wNDIgMTI1Ljg3OSA5Ni43NDIgMTIzLjE5NSBDOTIuODI0IDEyMy4xOTUgOTIuMDQyIDEyNC4zOTIgODkuMTE3IDEyNi45NDUgWiBNNzIuNzQyIDEyOC4xOTUgQzcyLjM5IDEyOC40NzQgNzIuMzkgMTI4LjQ3NCA3MC42MDkgMTI5Ljg4MyBDNTcuMDgxIDE0MC4zMzggNDIuMDQgMTQ3LjY5NyAyNi43NDIgMTU1LjE5NSBDMzAuMzI1IDE1Ni4zOSAzMC44NDEgMTU1Ljk4MiAzNC4xMzcgMTU0LjQyMiBDMzUuMDAzIDE1NC4wMTQgMzUuODcgMTUzLjYwNiAzNi43NjIgMTUzLjE4NSBDMzcuMjIzIDE1Mi45NiAzNy4yMjMgMTUyLjk2IDM5LjU1NSAxNTEuODIgQzQwLjQ5OSAxNTEuMzY0IDQxLjQ0MyAxNTAuOTA3IDQyLjQxNSAxNTAuNDM2IEM1NC4xODMgMTQ0LjYzNiA2NC43MDcgMTM3LjY4MiA3NC43NDIgMTI5LjE5NSBDNzQuMDgyIDEyOC44NjUgNzMuNDIyIDEyOC41MzUgNzIuNzQyIDEyOC4xOTUgWiBNMTAyLjkzIDEzMS42OTUgQzEwMi4zNDkgMTMxLjkyNyAxMDIuMzQ5IDEzMS45MjcgOTkuNDEgMTMzLjEwMiBDOTguNTMgMTMzLjQ2MyA5Ny42NDkgMTMzLjgyMyA5Ni43NDIgMTM0LjE5NSBDOTcuMDcyIDEzNC44NTUgOTcuNDAyIDEzNS41MTUgOTcuNzQyIDEzNi4xOTUgQzk4LjMyMiAxMzYuMDAyIDk4LjkwMiAxMzUuODA5IDk5LjUgMTM1LjYwOSBDMTAwLjI4MSAxMzUuMzQ5IDEwMS4wNjIgMTM1LjA4OSAxMDEuODY3IDEzNC44MiBDMTAyLjI3NiAxMzQuNjgzIDEwMi4yNzYgMTM0LjY4MyAxMDQuMzQ4IDEzMy45ODggQzEwNi4yODQgMTMzLjM0NyAxMDguMjMxIDEzMi43MzUgMTEwLjE4IDEzMi4xMzMgQzExMi43NDIgMTMxLjE5NSAxMTIuNzQyIDEzMS4xOTUgMTE0Ljc0MiAxMjkuMTk1IEMxMTAuMjY5IDEyOC44NTggMTA3LjA1NyAxMzAuMDI4IDEwMi45MyAxMzEuNjk1IFogTTc2Ljc0MiAxMzIuMTk1IEM3Ni40MTIgMTMyLjg1NSA3Ni4wODIgMTMzLjUxNSA3NS43NDIgMTM0LjE5NSBDNzYuNzMyIDEzMy44NjUgNzcuNzIyIDEzMy41MzUgNzguNzQyIDEzMy4xOTUgQzc4LjA4MiAxMzIuODY1IDc3LjQyMiAxMzIuNTM1IDc2Ljc0MiAxMzIuMTk1IFogTTcyLjc0MiAxMzUuMTk1IEM3Mi40MTIgMTM1Ljg1NSA3Mi4wODIgMTM2LjUxNSA3MS43NDIgMTM3LjE5NSBDNzIuNzMyIDEzNi44NjUgNzMuNzIyIDEzNi41MzUgNzQuNzQyIDEzNi4xOTUgQzc0LjA4MiAxMzUuODY1IDczLjQyMiAxMzUuNTM1IDcyLjc0MiAxMzUuMTk1IFogTTU0Ljc0MiAxNDcuMTk1IEM1NC40MTIgMTQ3Ljg1NSA1NC4wODIgMTQ4LjUxNSA1My43NDIgMTQ5LjE5NSBDNTQuNzMyIDE0OC44NjUgNTUuNzIyIDE0OC41MzUgNTYuNzQyIDE0OC4xOTUgQzU2LjA4MiAxNDcuODY1IDU1LjQyMiAxNDcuNTM1IDU0Ljc0MiAxNDcuMTk1IFogTTQ4LjAyNyAxNTAuOTM5IEM0Ny4yNjYgMTUxLjMyIDQ2LjUwNiAxNTEuNyA0NS43MjIgMTUyLjA5MiBDNDQuOTAxIDE1Mi41MDggNDQuMDggMTUyLjkyMyA0My4yMzQgMTUzLjM1MiBDNDIuMzk0IDE1My43NzMgNDEuNTUzIDE1NC4xOTUgNDAuNjg3IDE1NC42MyBDMzcuOTk1IDE1NS45ODEgMzUuMzA2IDE1Ny4zMzggMzIuNjE3IDE1OC42OTUgQzMwLjc5NiAxNTkuNjExIDI4Ljk3NCAxNjAuNTI2IDI3LjE1MiAxNjEuNDQxIEMyMi42OCAxNjMuNjg5IDE4LjIxMSAxNjUuOTQxIDEzLjc0MiAxNjguMTk1IEMxNy4xMjggMTY5LjMyNCAxNy41NjcgMTY5LjEzNiAyMC42OTkgMTY3LjgyNCBDMjEuNDc2IDE2Ny41MDEgMjIuMjUyIDE2Ny4xNzggMjMuMDUyIDE2Ni44NDUgQzIzLjg3OCAxNjYuNDg2IDI0LjcwNCAxNjYuMTI3IDI1LjU1NSAxNjUuNzU4IEMyNi40IDE2NS4zOTUgMjcuMjQ2IDE2NS4wMzMgMjguMTE3IDE2NC42NTkgQzQ3LjIyMiAxNTYuMjk2IDQ3LjIyMiAxNTYuMjk2IDUzLjc0MiAxNDkuMTk1IEM1MS4zMzUgMTQ5LjE5NSA1MC4xNzQgMTQ5Ljg1OSA0OC4wMjcgMTUwLjkzOSBaIE00Ny43NDIgMTU1LjE5NSBDNDcuNDEyIDE1NS44NTUgNDcuMDgyIDE1Ni41MTUgNDYuNzQyIDE1Ny4xOTUgQzQ3LjczMiAxNTYuODY1IDQ4LjcyMiAxNTYuNTM1IDQ5Ljc0MiAxNTYuMTk1IEM0OS4wODIgMTU1Ljg2NSA0OC40MjIgMTU1LjUzNSA0Ny43NDIgMTU1LjE5NSBaIE0zOS43NDIgMTYwLjE5NSBDNDAuMDcyIDE2MC4zNiA0MC4wNzIgMTYwLjM2IDQxLjc0MiAxNjEuMTk1IEM0NC4zNjcgMTYwLjI1OCA0NC4zNjcgMTYwLjI1OCA0Ni43NDIgMTU5LjE5NSBDNDYuNzQyIDE1OC41MzUgNDYuNzQyIDE1Ny44NzUgNDYuNzQyIDE1Ny4xOTUgQzQzLjg0NyAxNTcuMTk1IDQyLjE0NSAxNTguNjc4IDM5Ljc0MiAxNjAuMTk1IFogIiBmaWxsPSIjRDk4NjkwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMjcuMjU3ODEyNSw3OC44MDQ2ODc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC44MjEgLTAuMDEyIDEuNjQyIC0wLjAyNCAyLjQ4OCAtMC4wMzcgQzE3LjIwOSAtMC4wNzIgMzEuMDU2IDYuNjUxIDQxLjU5MSAxNi43ODUgQzY1LjAyMiA0MC40ODggNzUuMzA5IDcxLjgzOSA4My44MjIgMTAzLjI0MiBDODYuNzU2IDExMy44NTYgOTAuNzQzIDEyMy43NjYgOTYgMTMzLjQzOCBDOTYuMzgxIDEzNC4xNTEgOTYuNzYzIDEzNC44NjUgOTcuMTU2IDEzNS42MDEgQzk5LjQ1NyAxMzkuODg1IDEwMS44NDggMTQ0LjEwOSAxMDQuMjg3IDE0OC4zMTYgQzEyMC40MzcgMTc2LjM0MSAxMjcuNTM1IDIxMy4wMTkgMTE5LjY4NCAyNDQuODc1IEMxMTkuMzc2IDI0NS45NjggMTE5LjA2NyAyNDcuMDYxIDExOC43NSAyNDguMTg4IEMxMTUuOTM0IDI1OC43NDIgMTEzLjY1OCAyNjcuNTk4IDExNS43NSAyNzguNSBDMTE2Ljc2OCAyODQuMTgzIDExNy4wMDggMjg5Ljc0MiAxMTcuMDYyIDI5NS41IEMxMTcuMDggMjk2LjM0OCAxMTcuMDk3IDI5Ny4xOTYgMTE3LjExNSAyOTguMDcgQzExNy4xMSAzMDQuMjU5IDExNi4zMDQgMzA5LjM2IDExMiAzMTQuMTI1IEMxMDguNTkzIDMxNS43MzQgMTA2LjUxIDMxNS42NzMgMTAyLjc1IDMxNS4xODggQzkzLjQxOCAzMTEuNTk0IDg3LjA2MSAzMDYuMDM2IDgxLjEyNSAyOTguMTg4IEM4MC4xOTUgMjk2Ljk3OSA3OS4yNjYgMjk1Ljc3MSA3OC4zMzYgMjk0LjU2MiBDNzYuNzU2IDI5Mi41MDIgNzUuMTc4IDI5MC40MzkgNzMuNjAyIDI4OC4zNzUgQzcxLjc1IDI4Ni4xODcgNzEuNzUgMjg2LjE4NyA2OC43NSAyODQuMTg4IEM2NC4yMDkgMjg0LjcyOCA2NC4yMDkgMjg0LjcyOCA2Mi43NSAyODYuMTg4IEM2Mi40MTUgMjkxLjk2OCA2Mi43MjggMjk3LjQ5MyA2My43NSAzMDMuMTg4IEM2My40MiAzMDMuODQ4IDYzLjA5IDMwNC41MDcgNjIuNzUgMzA1LjE4OCBDNjEuODA0IDMxMC43NDYgNjIuNTM2IDMxNC4zMSA2NS43NSAzMTguOTM4IEM2OC41ODQgMzIzLjE0OSA2OS4wMyAzMjUuNzU4IDY4Ljc1IDMzMC44MTIgQzY4LjQ5NiAzMzUuNTExIDY4LjY1OCAzMzcuOTEzIDcxLjYyNSAzNDEuNjI1IEM3Mi4xNTkgMzQyLjE4MSA3Mi42OTIgMzQyLjczNiA3My4yNDIgMzQzLjMwOSBDNzYuNzc2IDM0Ny43MTIgNzYuODk0IDM1Mi4xMzkgNzYuNSAzNTcuNTYyIEM3Ni4zNTMgMzY0LjMxNiA3OC4yMjQgMzY3LjQxMSA4Mi43NSAzNzIuMTg4IEM4NC4xMDQgMzc0Ljg5NiA4My44MTUgMzc3LjE5NyA4My43NSAzODAuMTg4IEM4Mi42NDYgMzc4LjA1OCA4MS42OTggMzc2LjAzIDgwLjkzOCAzNzMuNzUgQzc5Ljc1IDM3MS4xODggNzkuNzUgMzcxLjE4OCA3Ny4xODggMzY4LjY4OCBDNzQuNjEyIDM2Ni4wNDYgNzQuMDU5IDM2NC43ODggNzMuNzUgMzYxLjE4OCBDNzMuMDkgMzYxLjE4OCA3Mi40MyAzNjEuMTg4IDcxLjc1IDM2MS4xODggQzcxLjQyIDM2Mi4xNzggNzEuMDkgMzYzLjE2OCA3MC43NSAzNjQuMTg4IEM3MC43MDEgMzYzLjc4OCA3MC43MDEgMzYzLjc4OCA3MC40NTMgMzYxLjc2NiBDNjkuNjY1IDM1NS45OCA2OC43MDYgMzUwLjc1NiA2Ni41NjIgMzQ1LjMxMiBDNjMuOTYxIDMzOC4xNTIgNjQuODE1IDMzMS42MyA2NS43NSAzMjQuMTg4IEM2NS40MiAzMjQuNTE3IDY1LjA5IDMyNC44NDggNjQuNzUgMzI1LjE4OCBDNjMuNzYgMzI1LjE4OCA2Mi43NyAzMjUuMTg4IDYxLjc1IDMyNS4xODggQzYxLjQyIDMyMy41MzggNjEuMDkgMzIxLjg4NyA2MC43NSAzMjAuMTg4IEM2MC4wOSAzMjAuMTg4IDU5LjQzIDMyMC4xODggNTguNzUgMzIwLjE4OCBDNTguNDIgMzIxLjE3OCA1OC4wOSAzMjIuMTY4IDU3Ljc1IDMyMy4xODggQzU3LjQyIDMyMy4xODggNTcuMDkgMzIzLjE4OCA1Ni43NSAzMjMuMTg4IEM1NS43MTMgMzE4LjkyMSA1NS41ODkgMzE0Ljc2OSA1NS41ODIgMzEwLjQwMiBDNTUuNTc5IDMwOS42NjQgNTUuNTc1IDMwOC45MjYgNTUuNTcyIDMwOC4xNjYgQzU1LjU2NyAzMDYuNjEyIDU1LjU2NSAzMDUuMDU4IDU1LjU2NSAzMDMuNTA0IEM1NS41NjMgMzAxLjEyOSA1NS41NDQgMjk4Ljc1NSA1NS41MjUgMjk2LjM4MSBDNTUuNTIyIDI5NC44NjcgNTUuNTIgMjkzLjM1NCA1NS41MiAyOTEuODQgQzU1LjUxMiAyOTEuMTMyIDU1LjUwNSAyOTAuNDI1IDU1LjQ5OCAyODkuNjk2IEM1NS41MTUgMjg2LjAyNSA1NS43MjkgMjgzLjMwOSA1Ny43NSAyODAuMTg4IEM1OC40MSAyODAuMTg4IDU5LjA3IDI4MC4xODggNTkuNzUgMjgwLjE4OCBDNTkuODI3IDI3Ni41MTQgNTkuNzc0IDI3My4zMTkgNTkuMTI1IDI2OS42ODggQzU4LjA4NSAyNjIuMDk3IDYwLjA1OCAyNTQuMTM2IDYxLjM2NyAyNDYuNjY4IEM2My43NDcgMjMyLjQwMyA2Mi40MyAyMTkuODcxIDU3Ljc1IDIwNi4xODggQzU3LjQ5NyAyMDUuMzY0IDU3LjI0NSAyMDQuNTQgNTYuOTg0IDIwMy42OTEgQzUzLjM1OSAxOTMuMTUzIDQ1Ljk4NiAxODMuOTE2IDM5Ljc1IDE3NC43OTMgQzMyLjM2MyAxNjMuOTQzIDI1Ljg0IDE1Mi44MTUgMTkuNzUgMTQxLjE4OCBDMTkuNTU2IDE0MC44MiAxOS41NTYgMTQwLjgyIDE4LjU3NyAxMzguOTU4IEM0LjAxNCAxMTEuMTEzIDAuMzY1IDgyLjQ4MiAtMi4wMzMgNTEuNTcyIEMtMi45MzcgNDAuMDYgLTMuOTc0IDI5LjQyNSAtMTIuMzg3IDIwLjc0MiBDLTE3Ljc2IDE2LjI1OSAtMjQuMzYgMTQuOTM4IC0zMS4yMjcgMTUuMjczIEMtMzEuNjg1IDE1LjI5NSAtMzEuNjg1IDE1LjI5NSAtMzQuMDA4IDE1LjQwNiBDLTM0LjQ4MSAxNS40MzIgLTM0LjQ4MSAxNS40MzIgLTM2Ljg3NSAxNS41NjIgQy0zNy44MjkgMTUuNjA2IC0zOC43ODMgMTUuNjUgLTM5Ljc2NiAxNS42OTUgQy00Ni44NTEgMTYuMDU1IC00Ni44NTEgMTYuMDU1IC01MC4yNSAxNy4xODggQy01MS41OTkgMTcuMjc5IC01Mi45NTIgMTcuMzE4IC01NC4zMDUgMTcuMzIgQy01NS4wODUgMTcuMzIyIC01NS44NjQgMTcuMzIzIC01Ni42NjggMTcuMzI0IEMtNTcuMDczIDE3LjMyMiAtNTcuMDczIDE3LjMyMiAtNTkuMTI1IDE3LjMxMiBDLTU5LjkyOCAxNy4zMTYgLTYwLjczMSAxNy4zMiAtNjEuNTU5IDE3LjMyNCBDLTY1LjU4NyAxNy4zMTggLTY5LjMxOSAxNy4xOSAtNzMuMjUgMTYuMTg4IEMtNzMuMjUgMTUuODU3IC03My4yNSAxNS41MjggLTczLjI1IDE1LjE4OCBDLTcyLjA5OSAxNS4xNzMgLTcwLjk0OCAxNS4xNTkgLTY5Ljc2MiAxNS4xNDUgQy01MC4zMzggMTQuNjY0IC0zMy40NDggOC44NDcgLTE1LjQyMiAxLjk1NiBDLTEwLjE5OSAwLjEwOCAtNS40OTggMC4wMDQgMCAwIFogIiBmaWxsPSIjRjRCNUI4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNjAuMjUsMTIyLjgxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEM4LjQ4OSAzLjk2MyAxNi4yMDEgNS41NjEgMjUuNTA0IDYuMjk5IEMyNi41MjIgNi4zODUgMjcuNTM5IDYuNDcyIDI4LjU4OCA2LjU2MSBDMzEuMDggNi43NzEgMzMuNTczIDYuOTc2IDM2LjA2NiA3LjE3NCBDMjguMjcxIDExLjY2NiAxNS4xNDIgMTAuMjMgNi41OTQgOC40NTEgQzMuOTg0IDcuNTAyIDEuNTUxIDYuNDE0IC0wLjkzNCA1LjE3NCBDLTguMjE4IDEuOTU5IC0xNS4wMjkgLTAuNjU0IC0yMi45MzQgLTEuODI2IEMtMjIuOTM0IC0xLjE2NiAtMjIuOTM0IC0wLjUwNiAtMjIuOTM0IDAuMTc0IEMtMjguNjg0IDMuMTc0IC0yOC42ODQgMy4xNzQgLTMwLjkzNCAzLjE3NCBDLTMwLjkzNCAzLjgzNCAtMzAuOTM0IDQuNDk0IC0zMC45MzQgNS4xNzQgQy0zMS42ODUgNS45MSAtMzIuNDM3IDYuNjQ2IC0zMy4yMTEgNy40MDUgQy00My44NDUgMTguMjIyIC00Ni4zNzUgMzUuMzY4IC00OC4zNjcgNDkuNzQgQy00OS4xNzEgNTQuNjE0IC01MC4zMzMgNTkuMzg1IC01MS41MjUgNjQuMTc2IEMtNTIuMzE0IDY3LjM3NyAtNTIuOTc1IDcwLjQ3MiAtNTMuNDMgNzMuNzQ0IEMtNTYuMDY4IDkxLjcwMiAtNjQuNzEyIDEwOS4yNTMgLTcyLjA1MyAxMjUuNjYyIEMtNzQuMTY1IDEzMC4zOTYgLTc2LjE3NyAxMzUuMTUyIC03OC4wNTkgMTM5Ljk4MyBDLTc5LjU2OCAxNDMuNzY0IC04MS4yNTEgMTQ3LjQ2OCAtODIuOTM0IDE1MS4xNzQgQy04My41OTQgMTUxLjE3NCAtODQuMjU0IDE1MS4xNzQgLTg0LjkzNCAxNTEuMTc0IEMtODUuMDQzIDE1MS44MTUgLTg1LjE1MyAxNTIuNDU1IC04NS4yNjYgMTUzLjExNSBDLTg2LjI2MSAxNTguNTQ2IC04Ny41OSAxNjMuMTgyIC04OS45MzQgMTY4LjE3NCBDLTkwLjI2NCAxNjkuMTY0IC05MC41OTQgMTcwLjE1NCAtOTAuOTM0IDE3MS4xNzQgQy05MS41OTQgMTcxLjE3NCAtOTIuMjU0IDE3MS4xNzQgLTkyLjkzNCAxNzEuMTc0IEMtOTIuOTcxIDE3MS44MTUgLTkzLjAwOCAxNzIuNDU1IC05My4wNDcgMTczLjExNSBDLTkzLjExMyAxNzMuOTggLTkzLjE3OCAxNzQuODQ1IC05My4yNDYgMTc1LjczNyBDLTkzLjMwNCAxNzYuNTgzIC05My4zNjIgMTc3LjQzIC05My40MjIgMTc4LjMwMyBDLTkzLjkzNCAxODEuMTc0IC05My45MzQgMTgxLjE3NCAtOTUuMzc1IDE4NC41MjYgQy05Ny4wNTYgMTg4LjQ2MiAtOTcuNzk2IDE5MS43ODIgLTk4LjU1OSAxOTUuOTg3IEMtOTkuODI1IDIwMi45NTYgLTk5LjgyNSAyMDIuOTU2IC0xMDAuOTM0IDIwNS4xNzQgQy0xMDIuMjU3IDIxOC44MjIgLTEwMC43MTYgMjMxLjY2MiAtOTUuMTg0IDI0NC4yMzcgQy05Mi45MDggMjQ5LjgxNSAtOTMuNTMxIDI1Ni4yNzMgLTkzLjkzNCAyNjIuMTc0IEMtOTQuMjY0IDI2Mi44MzQgLTk0LjU5NCAyNjMuNDk0IC05NC45MzQgMjY0LjE3NCBDLTk0LjMyIDI2NC4yNjkgLTkzLjcwNSAyNjQuMzY0IC05My4wNzMgMjY0LjQ2MSBDLTkwLjQwNSAyNjUuMzUgLTg5Ljk1OCAyNjYuMTA1IC04OC43MDcgMjY4LjU4IEMtODYuNDI5IDI3My41OTUgLTg2LjQwNCAyNzguMjQ0IC04Ni41NTkgMjgzLjY3NCBDLTg2LjU3NCAyODQuNjQgLTg2LjU5IDI4NS42MDYgLTg2LjYwNiAyODYuNjAyIEMtODYuOTg1IDMwMi42NzMgLTg5LjY1MiAzMTcuNTg3IC05NS44NjcgMzMyLjUwMiBDLTk5LjY1MiAzNDEuOTg0IC0xMDIuNDE2IDM1MS43MzMgLTEwNC45NjEgMzYxLjYwNCBDLTEwNi4xMTYgMzY1Ljg0NSAtMTA3LjUwOSAzNjkuOTY4IC0xMDkuMDA0IDM3NC4xIEMtMTExLjgwOSAzODMuMzc0IC0xMTIuNzYgMzkzLjAyNiAtMTEzLjkzNCA0MDIuNjEyIEMtMTE1Ljc2OSA0MTcuNTcyIC0xMTUuNzY5IDQxNy41NzIgLTExNi45ODggNDIzLjQxNiBDLTExOC41ODMgNDMxLjc4OCAtMTE4LjY3MSA0NDAuMzY4IC0xMTkuMDU5IDQ0OC44NjIgQy0xMTkuMTQ1IDQ1MC42NDIgLTExOS4yMzIgNDUyLjQyMyAtMTE5LjMyIDQ1NC4yMDMgQy0xMTkuNTMyIDQ1OC41MjcgLTExOS43MzUgNDYyLjg1IC0xMTkuOTM0IDQ2Ny4xNzQgQy0xMjEuNTg0IDQ2Ni44NDQgLTEyMy4yMzQgNDY2LjUxNCAtMTI0LjkzNCA0NjYuMTc0IEMtMTI0LjEyNSA0ODYuNzA2IC0xMjQuMTI1IDQ4Ni43MDYgLTEyMS45MzQgNDk2LjE3NCBDLTEyOC40MTEgNDkyLjQ5OCAtMTI4LjQxMSA0OTIuNDk4IC0xMjkuOTM0IDQ5MC4xNzQgQy0xMzAuNTMyIDQ4NS43MTUgLTEzMC40NjggNDgyLjk3NiAtMTI3LjkzNCA0NzkuMTc0IEMtMTI3LjYgNDcyLjg0MSAtMTI3LjYgNDcyLjg0MSAtMTI4LjkzNCA0NzAuMTc0IEMtMTI5LjI5MiA0NjQuNCAtMTI4Ljc4IDQ1OC44ODUgLTEyNy45MzQgNDUzLjE3NCBDLTEyNy45NzIgNDUxLjIzIC0xMjguMDQ5IDQ0OS4zMDEgLTEyOC4xOTEgNDQ3LjM2MiBDLTEyNy45MzQgNDQ1LjE3NCAtMTI3LjkzNCA0NDUuMTc0IC0xMjYuNDIyIDQ0Mi4wMDYgQy0xMjQuNDMzIDQzNy42MDcgLTEyNC43NTggNDMzLjU5OCAtMTI0Ljk5NiA0MjguODYyIEMtMTI1LjE4MSA0MjIuMjg0IC0xMjQuODE3IDQxNy43MDcgLTEyMS44MDkgNDExLjc2NCBDLTEyMC42MDEgNDA4LjE5IC0xMjAuNzk5IDQwNC43NjggLTEyMC45MzQgNDAxLjA0OSBDLTEyMS4yMTggMzkyLjkyIC0xMTkuNDEzIDM4OC44OTQgLTExNC45MzQgMzgyLjE3NCBDLTExNC45NDUgMzc5LjM0MiAtMTE1LjA0MSAzNzYuNTYxIC0xMTUuMTg0IDM3My43MzcgQy0xMTUuNDY5IDM2My43OTYgLTExMi40MDQgMzU3LjM3OSAtMTA2LjkzNCAzNDkuMTc0IEMtMTA2Ljc4NSAzNDcuMDMyIC0xMDYuNzEyIDM0NC44ODQgLTEwNi42ODQgMzQyLjczNyBDLTEwNi4yMjggMzM0LjU5NiAtMTAzLjYyMyAzMjcuMzk1IC05OC4xOTkgMzIxLjE5IEMtOTYuNDM3IDMxOC4zODQgLTk2Ljk5IDMxNi43NjYgLTk3LjU1OSAzMTMuNTQ5IEMtOTguMjU1IDMwNy42MTkgLTk3LjAzOCAzMDQuNzk0IC05NC4wNzggMjk5Ljc2NCBDLTkyLjMxIDI5NS43NjMgLTkyLjYwOSAyOTIuMDQzIC05Mi44NTUgMjg3Ljc0IEMtOTIuOTM0IDI4NS4xNzQgLTkyLjkzNCAyODUuMTc0IC05MS45MzQgMjgyLjE3NCBDLTkxLjc0NiAyNzguNjEyIC05MS43NDYgMjc4LjYxMiAtOTEuOTM0IDI3NS4xNzQgQy05My45MzQgMjczLjE3NCAtOTMuOTM0IDI3My4xNzQgLTk2LjYyMSAyNzIuNjEyIEMtMTAzLjg1NCAyNzMuODQgLTEwNy43MDMgMjgxLjEzNSAtMTExLjg3MSAyODYuNjc0IEMtMTE4LjYwNCAyOTUuNTk4IC0xMjQuODEyIDMwMS45IC0xMzYuMTIxIDMwMy42NzQgQy0xNDAuMTA0IDMwMi45NjYgLTE0MS40NyAzMDEuMzIzIC0xNDMuOTM0IDI5OC4xNzQgQy0xNDUuODU0IDI5My41NzQgLTE0Ni4yNSAyODkuMzUxIC0xNDYuMTg0IDI4NC40MjQgQy0xNDYuMTggMjgzLjcxNiAtMTQ2LjE3NiAyODMuMDA4IC0xNDYuMTcyIDI4Mi4yNzggQy0xNDYuMTA4IDI3OC40MDEgLTE0NS44MDIgMjc0Ljc2NCAtMTQ0LjkzNCAyNzAuOTg3IEMtMTQyLjI1NyAyNTguOTgyIC0xNDQuNjkxIDI0OC43OTcgLTE0Ny43OTkgMjM3LjEwNyBDLTE0OS4zMjggMjMxLjI2OSAtMTUwLjI4MyAyMjYuMjEyIC0xNDkuOTM0IDIyMC4xNzQgQy0xNTAuMjY0IDIyMC4xNzQgLTE1MC41OTQgMjIwLjE3NCAtMTUwLjkzNCAyMjAuMTc0IEMtMTUxLjczNCAxODEuNzc0IC0xNTEuNzM0IDE4MS43NzQgLTE0Ni45MzQgMTcyLjE3NCBDLTE0Ni42NzQgMTcwLjE1OSAtMTQ2LjQxNSAxNjguMTQ0IC0xNDYuMTc2IDE2Ni4xMjcgQy0xNDUuNjE1IDE2MS42MDYgLTE0NC4wNDUgMTU4LjIyMSAtMTQxLjkzNCAxNTQuMTc0IEMtMTQwLjkzNCAxNTIuMTc0IC0xNDAuOTM0IDE1Mi4xNzQgLTEzOS45MzQgMTQ5LjY3NCBDLTEzOC44MDMgMTQ2Ljg0NiAtMTM3LjYzOCAxNDQuNzMxIC0xMzUuOTM0IDE0Mi4xNzQgQy0xMzUuMjc5IDE0MC45NTQgLTEzNC42NDMgMTM5LjcyNCAtMTM0LjAyMyAxMzguNDg3IEMtMTMzLjg0OCAxMzguMTM3IC0xMzMuODQ4IDEzOC4xMzcgLTEzMi45NjMgMTM2LjM2OSBDLTEzMi42MDMgMTM1LjY0NSAtMTMyLjI0MiAxMzQuOTIgLTEzMS44NzEgMTM0LjE3NCBDLTEzMS41MDcgMTMzLjQ1IC0xMzEuMTQzIDEzMi43MjUgLTEzMC43NjggMTMxLjk3OSBDLTEzMC41OTMgMTMxLjYyOSAtMTMwLjU5MyAxMzEuNjI5IC0xMjkuNzExIDEyOS44NjIgQy0xMjkuMzk0IDEyOS4yMjYgLTEyOS4wNzcgMTI4LjU5MSAtMTI4Ljc1IDEyNy45MzYgQy0xMjcuOTM0IDEyNi4xNzQgLTEyNy45MzQgMTI2LjE3NCAtMTI2LjkzNCAxMjMuMTc0IEMtMTI2LjI3NCAxMjIuNTc2IC0xMjUuNjE0IDEyMS45NzggLTEyNC45MzQgMTIxLjM2MiBDLTEyMi40NTIgMTE4LjY0NyAtMTIyLjQ2NiAxMTYuNzQ2IC0xMjEuOTM0IDExMy4xNzQgQy0xMjAuOTM0IDExMi4xNzQgLTExOS45MzQgMTExLjE3NCAtMTE4LjkzNCAxMTAuMTc0IEMtMTE4LjIwMyAxMDcuODYgLTExNy41MzIgMTA1LjUyNiAtMTE2LjkzNCAxMDMuMTc0IEMtMTE2LjYwNCAxMDIuNTE0IC0xMTYuMjc0IDEwMS44NTQgLTExNS45MzQgMTAxLjE3NCBDLTExNS4zMzMgOTguOTk5IC0xMTQuODY2IDk2LjgyNyAtMTE0LjQzNCA5NC42MTIgQy0xMTMuOTM0IDkyLjE3NCAtMTEzLjkzNCA5Mi4xNzQgLTExMi45MzQgODkuMTc0IEMtMTEyLjM2MSA4Ny4zNDIgLTExMS43ODkgODUuNTEgLTExMS4yMiA4My42NzcgQy0xMTAuMTMxIDgwLjE3NCAtMTA5LjAzMyA3Ni42NzQgLTEwNy45MzQgNzMuMTc0IEMtMTA3LjYyOCA3Mi4yMDEgLTEwNy4zMjMgNzEuMjI4IC0xMDcuMDA4IDcwLjIyNSBDLTEwNS45MjUgNjYuODY1IC0xMDQuOTA0IDY0LjEyOSAtMTAyLjkzNCA2MS4xNzQgQy0xMDIuNjA0IDYwLjUxNCAtMTAyLjI3NCA1OS44NTQgLTEwMS45MzQgNTkuMTc0IEMtMTAxLjA1NyA1Ny40MjIgLTEwMC4xODEgNTUuNjcgLTk5LjMwNSA1My45MTcgQy05OC41OTEgNTIuNDg5IC05Ny44NzcgNTEuMDYxIC05Ny4xNjQgNDkuNjMyIEMtOTUuNDk1IDQ2LjI5MyAtOTMuODIzIDQyLjk1NSAtOTIuMTQxIDM5LjYyMyBDLTkxLjYxOSAzOC41ODggLTkxLjA5NiAzNy41NTMgLTkwLjU1OSAzNi40ODcgQy05MC4wOTcgMzUuNTc1IC04OS42MzYgMzQuNjY0IC04OS4xNiAzMy43MjUgQy04Ny45NjcgMzEuMjQ0IC04Ni45MjQgMjguNzQyIC04NS45MzQgMjYuMTc0IEMtODUuMjc0IDI2LjE3NCAtODQuNjE0IDI2LjE3NCAtODMuOTM0IDI2LjE3NCBDLTgzLjMxNSAyNS4xMDIgLTgyLjY5NiAyNC4wMjkgLTgyLjA1OSAyMi45MjQgQy04MS43MTEgMjIuMzIxIC04MS4zNjIgMjEuNzE4IC04MS4wMDQgMjEuMDk2IEMtNzkuOTM0IDE5LjE3NCAtNzkuOTM0IDE5LjE3NCAtNzkuMTcyIDE3LjMzNCBDLTcxLjk5NyA0LjgxOCAtNTcuMjg1IC00LjQ5NCAtNDMuOTM0IC04LjgyNiBDLTI4LjA3NyAtMTIuOTYyIC0xNC4wNjkgLTYuNjA0IDAgMCBaICIgZmlsbD0iI0YzQjJCNCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjQzLjkzMzU5Mzc1LDEzNC44MjU5Mjc3MzQzNzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS42MzUgMjAuMzggMS43NjYgNDEuNDU3IC0xMS44MTIgNTcuODc1IEMtMTYuOTY5IDYzLjMwOCAtMjIuNDYzIDY3LjgzOCAtMzAgNjkgQy0zMCA2OS42NiAtMzAgNzAuMzIgLTMwIDcxIEMtMTkuNjQzIDY4LjQ5NCAtMTIuMDU4IDYxLjg3MiAtNi40NDEgNTIuODYzIEMtMy43MTggNDcuNDUzIC0xLjYyIDQxLjc4NCAwLjQ4NCAzNi4xMDkgQzAuNzQ5IDM1LjM5NyAxLjAxNCAzNC42ODUgMS4yODcgMzMuOTUxIEMxLjg4NSAzMi4zMTQgMi40NTQgMzAuNjY2IDMuMDE2IDI5LjAxNiBDMy4zNCAyOC4zNSAzLjY2NSAyNy42ODUgNCAyNyBDNC45OSAyNi42NyA1Ljk4IDI2LjM0IDcgMjYgQzguOTI0IDI3LjkyNCA4LjE3NSAzMS4zMjUgOC4xODggMzMuODc1IEM4LjE1MyA0OS4zMzYgNC4xMzMgNjAuMjkgLTYgNzIgQy02LjY2IDcyIC03LjMyIDcyIC04IDcyIEMtOCA3Mi42NiAtOCA3My4zMiAtOCA3NCBDLTEwLjc5OSA3Ni4zMTggLTEzLjY2OSA3OC40OTIgLTE2LjU4NCA4MC42NiBDLTIwLjY3MiA4My43NjggLTIzLjg1NSA4Ni45MzUgLTI3IDkxIEMtMjYuMzQgOTEgLTI1LjY4IDkxIC0yNSA5MSBDLTI1LjE5MyA5MS42NzggLTI1LjM4NyA5Mi4zNTYgLTI1LjU4NiA5My4wNTUgQy0yNy41NjYgMTAwLjEzMSAtMjkuMzE5IDEwNy4yMTUgLTMwLjM1NSAxMTQuNDk2IEMtMzEuNDE1IDEyMS4yMTkgLTMzLjg4NSAxMjYuNTU1IC0zOCAxMzIgQy0zOC45OSAxMzIuNjYgLTM5Ljk4IDEzMy4zMiAtNDEgMTM0IEMtNDEuMyAxMjcuMDkzIC00MC4xODcgMTIwLjU2IC0zOCAxMTQgQy0zOC40ODIgMTE0LjQzMyAtMzguOTY0IDExNC44NjYgLTM5LjQ2MSAxMTUuMzEyIEMtNDAuMDkzIDExNS44NjkgLTQwLjcyNCAxMTYuNDI2IC00MS4zNzUgMTE3IEMtNDIuMDAxIDExNy41NTcgLTQyLjYyOCAxMTguMTE0IC00My4yNzMgMTE4LjY4OCBDLTQ1IDEyMCAtNDUgMTIwIC00NyAxMjAgQy00Ny40MzMgMTE1LjUxMyAtNDYuMzMgMTEzLjUzMyAtNDMuNjI1IDExMCBDLTQxLjE1NiAxMDYuNzQ5IC0zOS4zNjQgMTAzLjg1OSAtMzggMTAwIEMtNDMuMjU4IDEwMi4wMTEgLTQ4LjIxMSAxMDQuMDA3IC01MyAxMDcgQy01My42NiAxMDcgLTU0LjMyIDEwNyAtNTUgMTA3IEMtNTUuMzMgMTA1LjY4IC01NS42NiAxMDQuMzYgLTU2IDEwMyBDLTU2LjMzIDEwNC42NSAtNTYuNjYgMTA2LjMgLTU3IDEwOCBDLTU0LjAzIDEwOCAtNTEuMDYgMTA4IC00OCAxMDggQy00Ny4wNzIgMTEyLjMzMyAtNDcuMDcyIDExNS42NjcgLTQ4IDEyMCBDLTQ2LjM1IDEyMC4zMyAtNDQuNyAxMjAuNjYgLTQzIDEyMSBDLTQxLjkxNSAxNDAuNTc2IC00MS45MTUgMTQwLjU3NiAtNDcuMjk3IDE0OC4xODggQy00OSAxNTAgLTQ5IDE1MCAtNTEuMTggMTUxLjU1OSBDLTUzIDE1MyAtNTMgMTUzIC01My4zNzUgMTU2LjA2MiBDLTU0LjUzOSAxNjMuMzk3IC01OC41MzEgMTY5LjE0MiAtNjQuMTg4IDE3My44NzUgQy02OS4wODMgMTc3LjM4NiAtNzQuMjk0IDE3OS4yMDggLTgwIDE4MSBDLTg0LjUxNCAxODIuNTUyIC04OC42MjQgMTg0LjMyNiAtOTIuODEyIDE4Ni42MjUgQy0xMDEuNjk3IDE5MS4wOTUgLTEwOS4xODEgMTkwLjI0OCAtMTE4LjU1MSAxODcuNzQyIEMtMTIyLjI1MSAxODYuOTQ2IC0xMjUuNjU4IDE4Ni44MiAtMTI5LjQzOCAxODYuNzUgQy0xMzYuODA2IDE4Ni40IC0xNDEuNTI2IDE4NC4yIC0xNDcuODQ0IDE4MC43MDcgQy0xNTAuNTM0IDE3OS4yNTIgLTE1Mi45NjUgMTc4LjIwNCAtMTU1Ljg3NSAxNzcuMzEyIEMtMTY3LjY1NiAxNzMuNjQ3IC0xNzMuNjM1IDE2Ny4yNTIgLTE3OS40MzggMTU2LjUgQy0xODQuMTE5IDE0Ny4xNzggLTE4NC43MDcgMTM4Ljc3MyAtMTgyLjEzNyAxMjguNTc0IEMtMTc4LjUzMSAxMTguNjI1IC0xNzIuMjg5IDExNC4wNzkgLTE2My4yMDcgMTA5LjM3NSBDLTE2MC43NzIgMTA3Ljg1OCAtMTU5LjEyMSAxMDYuMTc2IC0xNTcuMTg4IDEwNC4wNjIgQy0xNDkuODggOTYuNDU0IC0xNDEuMjU5IDkzLjc4NiAtMTMxLjA4IDkyLjI1NSBDLTEyNC43MSA5MS4xOTMgLTExOS43NjMgODguNjIyIC0xMTQuMTE3IDg1LjU4MiBDLTExMC4xMTUgODMuNTUxIC0xMDYuNDI2IDgyLjU1NyAtMTAyIDgyIEMtMTAxLjE2IDgxLjg5MiAtMTAwLjMxOSA4MS43ODMgLTk5LjQ1MyA4MS42NzIgQy05Ny4zMDUgODEuNDE4IC05NS4xNTMgODEuMjA1IC05MyA4MSBDLTkzLjEwMiA4MC43MDIgLTkzLjEwMiA4MC43MDIgLTkzLjYxNyA3OS4xOTUgQy05NCA3NyAtOTQgNzcgLTkyLjEyNSA3My44NzUgQy04Ni44MTQgNjguMDU2IC03Ny4xNjIgNjguNjYxIC02OS44MTIgNjguMTI1IEMtNTIuMjQ3IDY2LjYwMiAtMzUuMTg3IDYxLjU3IC0yMyA0OCBDLTE0LjIzOCAzNi41NTYgLTExLjEyNSAyNC43NjQgLTEwLjQzOCAxMC42MjUgQy0xMC40MTYgMTAuMjA5IC0xMC40MTYgMTAuMjA5IC0xMC4zMDcgOC4xMDUgQy0xMC4yMDEgNi4wNyAtMTAuMSA0LjAzNSAtMTAgMiBDLTcuOTMgNS4xMDYgLTcuNzU5IDUuNjk3IC03Ljg0IDkuMTk1IEMtNy44NDUgOS41OTQgLTcuODQ1IDkuNTk0IC03Ljg3MyAxMS42MTMgQy03Ljg5NCAxMi40NDIgLTcuOTE2IDEzLjI3MSAtNy45MzggMTQuMTI1IEMtNy45OTkgMTcuMDg3IC04LjAyMSAyMC4wMzYgLTggMjMgQy03LjY3IDIzLjMzIC03LjM0IDIzLjY2IC03IDI0IEMtNi4zNCAyMi41MTUgLTYuMzQgMjIuNTE1IC0zIDE1IEMtMi4zNCAxNSAtMS42OCAxNSAtMSAxNSBDLTAuNjcgMTAuMDUgLTAuMzQgNS4xIDAgMCBaICIgZmlsbD0iI0VEOThBNCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTI4LDEyMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzQuMzc3IDIuNDc4IDguMDkzIDMuNjYzIDEzLjAyMyA0LjQ2MSBDMjIuNTE0IDYuMjQyIDMwLjkxMyAxMC4xODcgMzYuODU1IDE3LjkyMiBDMzkuNTY4IDIxLjI0OCA0Mi41NDcgMjIuNjIyIDQ2LjUgMjQuMzEyIEM1My42MzggMjcuNjIzIDU3LjU0MSAzMS4wMTMgNjAuNTM5IDM4LjMxNiBDNjIuNDcyIDQ0LjA4NyA2My4xODkgNDkuODgzIDYzLjU2MiA1NS45MzggQzYzLjIzMyA1Ni4xMDMgNjMuMjMzIDU2LjEwMyA2MS41NjIgNTYuOTM4IEM2MC42MTIgNTguODA0IDU5LjY2OCA2MC42NzIgNTguNzUgNjIuNTU1IEM1NC45NDQgNzAuMTkyIDUwLjk3OCA3Ny4yOTcgNDMuNTYyIDgxLjkzOCBDNDEuMDczIDgyLjcxOSAzOS4yIDgyLjg4MyAzNi41NjIgODIuOTM4IEMzNy44ODIgODEuMjg4IDM5LjIwMiA3OS42MzcgNDAuNTYyIDc3LjkzOCBDMzkuOTAzIDc3LjYwOCAzOS4yNDMgNzcuMjc4IDM4LjU2MiA3Ni45MzggQzQxLjIwMiA3NC45NTcgNDMuODQzIDcyLjk3OCA0Ni41NjIgNzAuOTM4IEM0NS45MDMgNzAuNjA4IDQ1LjI0MyA3MC4yNzggNDQuNTYyIDY5LjkzOCBDNDQuMjMzIDY4Ljk0NyA0My45MDMgNjcuOTU3IDQzLjU2MiA2Ni45MzggQzQyLjczOCA2Ny45MjggNDIuNzM4IDY3LjkyOCAzOC41NjIgNzIuOTM4IEMzNy45MDMgNzIuMjc4IDM3LjI0MyA3MS42MTggMzYuNTYyIDcwLjkzOCBDMzYuMzY5IDcxLjQ5MiAzNi4xNzYgNzIuMDQ2IDM1Ljk3NyA3Mi42MTcgQzM1Ljg0NiA3Mi45NzkgMzUuODQ2IDcyLjk3OSAzNS4xODggNzQuODEyIEMzNS4wNiA3NS4xNzIgMzUuMDYgNzUuMTcyIDM0LjQxNCA3Ni45OTIgQzMzLjU2MiA3OC45MzggMzMuNTYyIDc4LjkzOCAzMS41NjIgODAuOTM4IEMzMS42MjEgODEuNzI2IDMxLjY3OSA4Mi41MTUgMzEuNzM4IDgzLjMyOCBDMzEuNTYyIDg1LjkzOCAzMS41NjIgODUuOTM4IDI5LjQ4IDg3LjkyMiBDMjguNTc5IDg4LjUwNSAyNy42NzggODkuMDg3IDI2Ljc1IDg5LjY4OCBDMjUuODU3IDkwLjI4IDI0Ljk2MyA5MC44NzMgMjQuMDQzIDkxLjQ4NCBDMTkuMTc1IDk0LjMzNiAxNC41OTUgOTQuMjEyIDkuMDgyIDk0LjQ2MSBDNi4xNTIgOTQuODU4IDQuMzc1IDk1LjM0OSAxLjczIDk2LjQ2NSBDLTIuODU4IDk4LjMwNSAtNy4wNSA5OC4yOCAtMTEuOTM4IDk4LjEyNSBDLTEyLjc2IDk4LjExMSAtMTMuNTgyIDk4LjA5OCAtMTQuNDMgOTguMDg0IEMtMTYuNDMzIDk4LjA0OSAtMTguNDM1IDk3Ljk5NSAtMjAuNDM4IDk3LjkzOCBDLTIwLjQzOCA5Ny4yNzggLTIwLjQzOCA5Ni42MTggLTIwLjQzOCA5NS45MzggQy0yMC45NTMgOTUuNTQ2IC0yMS40NjkgOTUuMTU0IC0yMiA5NC43NSBDLTIyLjQ3NCA5NC4xNTIgLTIyLjk0OSA5My41NTQgLTIzLjQzOCA5Mi45MzggQy0yMy4yMTEgOTEuODI0IC0yMi45ODQgOTAuNzEgLTIyLjc1IDg5LjU2MiBDLTIyLjQzOCA4NS45MzggLTIyLjQzOCA4NS45MzggLTIzLjY2IDg0LjQ0MSBDLTI1LjIwNSA4My4yMTEgLTI2LjgyIDgyLjA3IC0yOC40MzggODAuOTM4IEMtMjguNzY3IDgwLjI3OCAtMjkuMDk3IDc5LjYxOCAtMjkuNDM4IDc4LjkzOCBDLTMwLjc1NyA3OC45MzggLTMyLjA3NyA3OC45MzggLTMzLjQzOCA3OC45MzggQy0zMi4xMTggNzkuNTk3IC0zMC43OTggODAuMjU3IC0yOS40MzggODAuOTM4IEMtMjkuNDM4IDgxLjU5NyAtMjkuNDM4IDgyLjI1NyAtMjkuNDM4IDgyLjkzOCBDLTM2LjM2MyA4Mi4wMjEgLTQwLjM2NiA4MC43NjEgLTQ1LjQzOCA3NS45MzggQy00NS45MzMgNzUuNzczIC00NS45MzMgNzUuNzczIC00OC40MzggNzQuOTM4IEMtNDguNzY3IDc1LjkyOCAtNDkuMDk3IDc2LjkxOCAtNDkuNDM4IDc3LjkzOCBDLTQ5LjQzOCA3My45MzggLTQ5LjQzOCA3My45MzggLTQ4LjQzOCA3MC45MzggQy00OS4wNTYgNzAuNDYzIC00OS42NzUgNjkuOTg5IC01MC4zMTIgNjkuNSBDLTU0LjA0MiA2NS4wMDIgLTU0LjQzOCA1OS42NDcgLTU0LjQzOCA1My45MzggQy01NS4xNzQgNTMuODUxIC01NS45MSA1My43NjUgLTU2LjY2OCA1My42NzYgQy02Mi44MTcgNTIuNzkgLTY2LjUwMSA1Mi4xMDUgLTcwLjQzOCA0Ni45MzggQy03MC45NjcgNDYuMzUxIC03MS40OTcgNDUuNzY0IC03Mi4wNDMgNDUuMTYgQy03NS40MzUgMzkuNzU0IC03My44NTggMzEuMTggLTcyLjY4OCAyNS4xMjUgQy03MC45MzUgMTguNTM4IC02OC41NzkgMTIuNzIgLTYyLjY5NSA4Ljg4NyBDLTU4Ljc4NSA3LjI0MyAtNTQuNjUyIDYuOTcxIC01MC40NjkgNi40NTMgQy00NC4yNzcgNS40IC00MC45OTEgMS44NTggLTM3LjQzOCAtMy4wNjIgQy0zOC4wOTcgLTMuMDYyIC0zOC43NTcgLTMuMDYyIC0zOS40MzggLTMuMDYyIEMtMzkuNDM4IC0zLjcyMiAtMzkuNDM4IC00LjM4MiAtMzkuNDM4IC01LjA2MiBDLTI1LjA3OSAtNy4xMTQgLTEyLjc3MiAtNy4yNzYgMCAwIFogIiBmaWxsPSIjRUNCRUJBIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNjcuNDM3NSwyMTAuMDYyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjM3NSAyLjc1IC0wLjM3NSAyLjc1IC0yIDYgQy01LjIwMiA3Ljc0OSAtOC41MjUgOC45MSAtMTIgMTAgQy04LjYyMyA5LjQ2MyAtNS4zMDMgOC44ODkgLTIgOCBDLTEuOTI0IDExLjk2NCAtMi4wMzIgMTUuMTI3IC0zIDE5IEMtMS42OCAxOC41MDUgLTEuNjggMTguNTA1IDUgMTYgQzcuMjkxIDIyLjg3NCA2LjQ0OCAzMi41ODEgMy42MjkgMzkuMjM4IEMyLjE4MSA0MS41ODMgMC42MjQgNDMuNzc3IC0xIDQ2IEMtMi4wNzkgNDkuMjM3IC0xLjk2MyA1MS44MzQgLTEuODM0IDU1LjIwOSBDLTEuNTQ5IDYzLjQxIC0xLjc3NiA2OS4yODYgLTcgNzYgQy04LjI2MyA3OC41MjcgLTcuOTg0IDgwLjU4NSAtNy44ODUgODMuMzU1IEMtNy41MjkgOTMuOTMgLTcuNTI5IDkzLjkzIC0xMCA5OC44MTIgQy0xMi43NjYgMTA0LjQ2MSAtMTIuMjY3IDExMC4xNzEgLTEyLjAyNyAxMTYuMzE0IEMtMTEuODc4IDEyMC42NjUgLTExLjc3MyAxMjQuMDkxIC0xNCAxMjggQy0xNC42NiAxMjguMzMgLTE1LjMyIDEyOC42NiAtMTYgMTI5IEMtMTYuMjM0IDEzMS4zMjYgLTE2LjM2MSAxMzMuNjYzIC0xNi40MzggMTM2IEMtMTcuMDYyIDE0OC4yNjUgLTE3LjA2MiAxNDguMjY1IC0yMCAxNTMgQy0yMi42MjUgMTU0LjUgLTIyLjYyNSAxNTQuNSAtMjYgMTU1IEMtMjcuMjM4IDE1NS4yMDYgLTI4LjQ3NSAxNTUuNDEzIC0yOS43NSAxNTUuNjI1IEMtMzQuNTM1IDE1Ni4wODIgLTM5LjMyMiAxNTYuMTA1IC00NC4xMjUgMTU2LjEyNSBDLTQ0Ljg4OSAxNTYuMTMgLTQ1LjY1MyAxNTYuMTM0IC00Ni40NCAxNTYuMTM5IEMtNTEuMDYyIDE1Ni4xMjYgLTU1LjQ0MSAxNTUuNzYyIC02MCAxNTUgQy02MC4wMjcgMTUyLjY4OCAtNjAuMDQ2IDE1MC4zNzUgLTYwLjA2MiAxNDguMDYyIEMtNjAuMDc0IDE0Ni43NzUgLTYwLjA4NiAxNDUuNDg3IC02MC4wOTggMTQ0LjE2IEMtNjAgMTQxIC02MCAxNDEgLTU5IDE0MCBDLTU5LjY2IDEzOS42NyAtNjAuMzIgMTM5LjM0IC02MSAxMzkgQy02My4yMjUgMTMxLjAwOCAtNjMuMDk0IDEyMi44MjcgLTYyLjk2MSAxMTQuNjE2IEMtNjIuODY4IDEwNS4wMTQgLTYzLjkzOCA5NS41MzMgLTY1IDg2IEMtNjQuMzc0IDg1LjkzOSAtNjMuNzQ3IDg1Ljg3OSAtNjMuMTAyIDg1LjgxNiBDLTYyLjI4NCA4NS43MzMgLTYxLjQ2NyA4NS42NDkgLTYwLjYyNSA4NS41NjIgQy01OS44MTMgODUuNDgxIC01OS4wMDEgODUuNCAtNTguMTY0IDg1LjMxNiBDLTU2IDg1IC01NiA4NSAtNTQgODQgQy01My41ODYgODEuNzE1IC01My41ODYgODEuNzE1IC01My4zNzUgNzguOTM4IEMtNTMuMjUxIDc3LjMwOCAtNTMuMTI3IDc1LjY3OSAtNTMgNzQgQy01NS4zMSA3My44MzUgLTU1LjMxIDczLjgzNSAtNjcgNzMgQy02Ni4zNCA3Mi44MzUgLTY2LjM0IDcyLjgzNSAtNjMgNzIgQy02My4zNTEgNzEuMzE5IC02My43MDEgNzAuNjM5IC02NC4wNjIgNjkuOTM4IEMtNjUuMjI2IDY2LjI5MSAtNjQuNzI4IDYzLjcxNSAtNjQgNjAgQy02NC45OSA2MCAtNjUuOTggNjAgLTY3IDYwIEMtNjcuNTMzIDU3LjYwNiAtNjguMDUyIDU1LjIxMSAtNjguNTYyIDUyLjgxMiBDLTY4LjcxNCA1Mi4xMzkgLTY4Ljg2NSA1MS40NjUgLTY5LjAyMSA1MC43NzEgQy02OS44NCA0Ni44NjcgLTcwLjEyOCA0My44NDggLTY5IDQwIEMtNjkuODU1IDM5Ljc5NSAtNzAuNzA5IDM5LjU5IC03MS41OSAzOS4zNzkgQy03Mi42OTUgMzkuMTA5IC03My43OTkgMzguODQgLTc0LjkzOCAzOC41NjIgQy03Ni4wNCAzOC4yOTYgLTc3LjE0MiAzOC4wMjkgLTc4LjI3NyAzNy43NTQgQy04MSAzNyAtODEgMzcgLTgyIDM2IEMtODIuMzk3IDMzLjY1MyAtODIuNzQ0IDMxLjI5NyAtODMuMDYyIDI4LjkzOCBDLTgzLjIzOSAyNy42NDcgLTgzLjQxNiAyNi4zNTcgLTgzLjU5OCAyNS4wMjcgQy04My43MyAyNC4wMjggLTgzLjg2MyAyMy4wMjkgLTg0IDIyIEMtODEuNjkgMjIgLTc5LjM4IDIyIC03NyAyMiBDLTc5LjY0IDIwLjY4IC04Mi4yOCAxOS4zNiAtODUgMTggQy04NSAxNi4wMiAtODUgMTQuMDQgLTg1IDEyIEMtNzcuMzc1IDEyLjg3NSAtNzcuMzc1IDEyLjg3NSAtNzQgMTQgQy03NC4zMyAxMC43IC03NC42NiA3LjQgLTc1IDQgQy03Mi43NzEgNC4zMTEgLTcwLjU0MSA0LjYyNCAtNjguMzEyIDQuOTM4IEMtNjcuMDcxIDUuMTEyIC02NS44MyA1LjI4NiAtNjQuNTUxIDUuNDY1IEMtNjIuNTY0IDUuNzY0IC02MC41NzggNi4wOTIgLTU4LjYxNSA2LjUyMyBDLTQxLjU1MyA5LjYzNSAtMjAuMzUzIDcuODM5IC00LjQ3NyAxLjAyMyBDLTIgMCAtMiAwIDAgMCBaICIgZmlsbD0iI0QzNzg4MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTMyLDQ1MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzQ5IDAuMDAxIDAuMzQ5IDAuMDAxIDIuMTE4IDAuMDA2IEMyLjgyIDAuMDA3IDMuNTIyIDAuMDA3IDQuMjQ1IDAuMDA4IEMzNC42MjcgMC4xMTYgNjIuODk4IDkuNzQzIDg0Ljc0MyAzMS4zODEgQzEwMy4wNyA1MC4xMzEgMTEyLjQ2NyA3NC4yODIgMTEzLjc0MyAxMDAuMzgxIEMxMTMuNzY5IDEwMC44MTEgMTEzLjc2OSAxMDAuODExIDExMy45MDMgMTAyLjk4NyBDMTE0LjgxMyAxMzEuMDMgMTA0LjA0NyAxNTQuMDI0IDg5LjIzOSAxNzcuMDA2IEM4Mi4zNjYgMTg3LjkxNyA3OS4yMzMgMTk5LjQyOCA4MC43NDMgMjEyLjM4MSBDODIuMTIxIDIxOC4xODcgODQuMDczIDIyNC4wNCA4Ni43NDMgMjI5LjM4MSBDODYuNzgzIDIzMS43MTQgODYuNzg2IDIzNC4wNDggODYuNzQzIDIzNi4zODEgQzg0Ljg2OCAyMzcuMDA2IDg0Ljg2OCAyMzcuMDA2IDgyLjc0MyAyMzcuMzgxIEM4Mi4wODMgMjM2LjcyMSA4MS40MjMgMjM2LjA2MSA4MC43NDMgMjM1LjM4MSBDODAuNDEzIDIzNy4wMzEgODAuMDgzIDIzOC42ODEgNzkuNzQzIDI0MC4zODEgQzc4LjA5MyAyNDAuNzExIDc2LjQ0MyAyNDEuMDQxIDc0Ljc0MyAyNDEuMzgxIEM3NC40MTMgMjQwLjA2MSA3NC4wODMgMjM4Ljc0MSA3My43NDMgMjM3LjM4MSBDNzMuMDgzIDIzNy4zODEgNzIuNDIzIDIzNy4zODEgNzEuNzQzIDIzNy4zODEgQzcxLjQxMyAyMzguMDQxIDcxLjA4MyAyMzguNzAxIDcwLjc0MyAyMzkuMzgxIEM2OS4xIDI0MC43NDMgNjcuNDM1IDI0Mi4wOCA2NS43NDMgMjQzLjM4MSBDNjQuNDIzIDI0Mi43MjEgNjMuMTAzIDI0Mi4wNjEgNjEuNzQzIDI0MS4zODEgQzYxLjc0MyAyNDAuMDYxIDYxLjc0MyAyMzguNzQxIDYxLjc0MyAyMzcuMzgxIEM2MS4wODMgMjM3LjM4MSA2MC40MjMgMjM3LjM4MSA1OS43NDMgMjM3LjM4MSBDNTkuMDgzIDIzOS4wMzEgNTguNDIzIDI0MC42ODEgNTcuNzQzIDI0Mi4zODEgQzU1LjQzIDI0Mi4yNTYgNTUuNDMgMjQyLjI1NiA1Mi43NDMgMjQxLjM4MSBDNTAuOTMgMjM4LjMxOSA1MC45MyAyMzguMzE5IDQ5Ljc0MyAyMzUuMzgxIEM0OS4xNjUgMjM2LjA2MiA0OC41ODggMjM2Ljc0MiA0Ny45OTMgMjM3LjQ0NCBDNDcuNjIyIDIzNy43NjMgNDcuNjIyIDIzNy43NjMgNDUuNzQzIDIzOS4zODEgQzQzLjQ5MyAyMzkuMTMxIDQzLjQ5MyAyMzkuMTMxIDQxLjc0MyAyMzguMzgxIEM0MS40MTMgMjM3LjA2MSA0MS4wODMgMjM1Ljc0MSA0MC43NDMgMjM0LjM4MSBDMzkuOTE4IDIzNC43MTEgMzkuOTE4IDIzNC43MTEgMzUuNzQzIDIzNi4zODEgQzM1LjQxMyAyMzQuNzMxIDM1LjA4MyAyMzMuMDgxIDM0Ljc0MyAyMzEuMzgxIEMzNC4yODkgMjMxLjg3NiAzMy44MzUgMjMyLjM3MSAzMy4zNjggMjMyLjg4MSBDMzEuNzQzIDIzNC4zODEgMzEuNzQzIDIzNC4zODEgMjkuNzQzIDIzNC4zODEgQzMwLjg3IDIzMS42MTMgMzIuMDA2IDIzMC4xMjUgMzQuMTggMjI4LjAwNiBDMzkuNjc5IDIyMi4zNzQgNDAuMjMyIDIxNy4wMTcgNDAuNDMgMjA5LjUwNiBDNDAuNDY1IDIwOC42MjcgNDAuNDk5IDIwNy43NDggNDAuNTM0IDIwNi44NDIgQzQwLjYxNiAyMDQuNjg5IDQwLjY4MSAyMDIuNTM1IDQwLjc0MyAyMDAuMzgxIEMzOS4wOTMgMjAwLjM4MSAzNy40NDMgMjAwLjM4MSAzNS43NDMgMjAwLjM4MSBDMzQuNzc2IDE5Ny4yNTkgMzQuNzUzIDE5NC44NiAzNS4xOCAxOTEuNjMxIEMzNS4yODIgMTkwLjgzMiAzNS4zODQgMTkwLjAzMyAzNS40ODkgMTg5LjIwOSBDMzUuNTczIDE4OC42MDYgMzUuNjU3IDE4OC4wMDMgMzUuNzQzIDE4Ny4zODEgQzM0Ljc1MyAxODcuNzExIDMzLjc2MyAxODguMDQxIDMyLjc0MyAxODguMzgxIEMzMC43MzQgMTg4LjEwNSAyOC43MzEgMTg3Ljc3OSAyNi43NDMgMTg3LjM4MSBDMjYuNzQzIDE4NS43MzEgMjYuNzQzIDE4NC4wODEgMjYuNzQzIDE4Mi4zODEgQzI3LjQwMyAxODIuMDUxIDI4LjA2MyAxODEuNzIxIDI4Ljc0MyAxODEuMzgxIEMyOC43NDMgMTgzLjAzMSAyOC43NDMgMTg0LjY4MSAyOC43NDMgMTg2LjM4MSBDMjkuNjM1IDE4NS44NzYgMzAuNTI3IDE4NS4zNyAzMS40NDYgMTg0Ljg1IEMzMi42MjggMTg0LjE5MyAzMy44MSAxODMuNTM3IDM0Ljk5MyAxODIuODgxIEMzNS41NzkgMTgyLjU0NyAzNi4xNjYgMTgyLjIxMyAzNi43NyAxODEuODY5IEM0MC4xMjkgMTgwLjAyIDQxLjgwOSAxNzkuMzgxIDQ1Ljc0MyAxNzkuMzgxIEM0NS4wNjIgMTg0LjY3OSA0Mi41MDUgMTg3LjcyNiAzOS4zMzcgMTkxLjg4MSBDMzcuNjkzIDE5NC40NiAzNy4xMyAxOTYuMzczIDM2Ljc0MyAxOTkuMzgxIEM0My4xNzIgMTk1LjIzOCA0My4xNzIgMTk1LjIzOCA0NS43NDMgMTkyLjM4MSBDNDYuNDAzIDE5Mi43MTEgNDcuMDYzIDE5My4wNDEgNDcuNzQzIDE5My4zODEgQzQ3LjA4MyAxOTQuMzcxIDQ2LjQyMyAxOTUuMzYxIDQ1Ljc0MyAxOTYuMzgxIEM0NC4yNzUgMjAxLjY0NiA0My40NTUgMjA2LjkwOCA0My43NDMgMjEyLjM4MSBDNDQuNTE0IDIxMS4xNTIgNDUuMjg1IDIwOS45MjMgNDYuMDU1IDIwOC42OTQgQzQ2LjQ4NSAyMDguMDA5IDQ2LjkxNCAyMDcuMzI1IDQ3LjM1NiAyMDYuNjE5IEM0Ny44MTQgMjA1Ljg4MSA0OC4yNzEgMjA1LjE0MiA0OC43NDMgMjA0LjM4MSBDNDkuMjc0IDIwMy42MTEgNDkuODA1IDIwMi44NDIgNTAuMzUyIDIwMi4wNDkgQzUyLjA2NSAxOTguNzY0IDUyLjMzMyAxOTYuMDYzIDUyLjY4IDE5Mi4zODEgQzUzLjUzIDE4NC45OTUgNTUuMjk3IDE3OC40MjIgNTcuNzQzIDE3MS4zODEgQzU3LjA4MyAxNzEuMDUxIDU2LjQyMyAxNzAuNzIxIDU1Ljc0MyAxNzAuMzgxIEM2MS4wNCAxNjMuNzg2IDY3LjUyNCAxNTYuMTIxIDc1Ljc0MyAxNTMuMzgxIEM3NS43NDMgMTUyLjcyMSA3NS43NDMgMTUyLjA2MSA3NS43NDMgMTUxLjM4MSBDNzcuMDU3IDE1MC4wMjkgNzguMzk1IDE0OC42OTkgNzkuNzQzIDE0Ny4zODEgQzg4LjUyMyAxMzYuNTYzIDg4LjUyMyAxMzYuNTYzIDg5Ljc0MyAxMjkuMzgxIEM4OS45NDkgMTI4LjIyNiA5MC4xNTUgMTI3LjA3MSA5MC4zNjggMTI1Ljg4MSBDOTEuMDk4IDExOS40MyA5MC44MTkgMTEyLjg2NSA5MC43NDMgMTA2LjM4MSBDODkuNzUzIDEwNi4zODEgODguNzYzIDEwNi4zODEgODcuNzQzIDEwNi4zODEgQzg3LjYwOCAxMDYuOTg5IDg3LjQ3MiAxMDcuNTk4IDg3LjMzMyAxMDguMjI1IEM4My4yIDEyNS4wNTQgNzYuMjUgMTM5LjEzNSA2MS43NDMgMTQ5LjM4MSBDNTkuMDIyIDE1MC4xMjIgNTYuNTgyIDE1MC4xODkgNTMuNzQzIDE1MC4zODEgQzUzLjc0MyAxNDkuNzIxIDUzLjc0MyAxNDkuMDYxIDUzLjc0MyAxNDguMzgxIEM1NC4zMSAxNDguMTIzIDU0LjMxIDE0OC4xMjMgNTcuMTggMTQ2LjgxOSBDNjguNzE3IDE0MC45OTkgNzYuMzUxIDEzMi40OTMgODAuNzQzIDEyMC4zODEgQzgxLjU3NCAxMTYuOTQ2IDgyLjA2OCAxMTMuNTEzIDgyLjQ5MyAxMTAuMDA2IEM4Mi41NTMgMTA5LjUyOCA4Mi41NTMgMTA5LjUyOCA4Mi44NTQgMTA3LjExMSBDODUuMjcgODYuMjY4IDg0LjI3NSA2Ni45NjUgNzAuNjc3IDQ5Ljc2OCBDNjguNDQ2IDQ3LjIxMiA2Ni4xMzUgNDQuNzg2IDYzLjc0MyA0Mi4zODEgQzYzLjA3OCA0MS42ODEgNjIuNDEzIDQwLjk4MSA2MS43MjcgNDAuMjYgQzQ1LjQyMSAyNC4yOTYgMTguOTA5IDE4LjEyMyAtMy4xNDEgMTguMTMyIEMtMTAuODM5IDE4LjIyNSAtMTcuODM2IDE5LjI5NCAtMjUuMjU3IDIxLjM4MSBDLTI2LjYxNCAyMS43MjYgLTI3Ljk3IDIyLjA3IC0yOS4zMjcgMjIuNDEyIEMtMzkuNjg0IDI1LjEzMiAtNDguOTIxIDI5LjE3MSAtNTguMjU3IDM0LjM4MSBDLTU5LjM5IDM1LjAxIC02MC41MjMgMzUuNjM5IC02MS42OTEgMzYuMjg3IEMtNjguNzMzIDQwLjQxMyAtNzQuODIgNDUuMTggLTgwLjk0MSA1MC41MjIgQy04NS45NjQgNTQuODk2IC05MS4yNDMgNTguOTQ2IC05Ni41MDggNjMuMDIzIEMtOTguMjcyIDY0LjM5MyAtMTAwLjAyOSA2NS43NzMgLTEwMS43ODQgNjcuMTU0IEMtMTAyLjkyMSA2OC4wNDMgLTEwNC4wNTggNjguOTMxIC0xMDUuMTk1IDY5LjgxOSBDLTEwNi4xOTQgNzAuNjAxIC0xMDcuMTkzIDcxLjM4MyAtMTA4LjIyMiA3Mi4xOSBDLTExMS40NjggNzQuNTM0IC0xMTQuNzUxIDc2LjQ1NCAtMTE4LjI1NyA3OC4zODEgQy0xMTguMjU3IDc3LjM5MSAtMTE4LjI1NyA3Ni40MDEgLTExOC4yNTcgNzUuMzgxIEMtMTE2LjM0MyA3My43NiAtMTE2LjM0MyA3My43NiAtMTEzLjYzMiA3MS45NDQgQy0xMDguOTQ0IDY4LjY2NiAtMTA0LjU3MyA2NS4xOTcgLTEwMC4yNTcgNjEuNDQ0IEMtOTkuNjU4IDYwLjkyNSAtOTkuMDYgNjAuNDA3IC05OC40NDMgNTkuODczIEMtOTcuMjYgNTguODQ5IC05Ni4wNzggNTcuODI0IC05NC44OTYgNTYuNzk5IEMtODIuNjcyIDQ2LjIyMSAtNjkuNzMyIDM2LjIxNiAtNTUuNjMyIDI4LjI1NiBDLTU1LjAwNiAyNy45MDIgLTU0LjM4IDI3LjU0OCAtNTMuNzM1IDI3LjE4NCBDLTQ5LjM3MyAyNC44MDQgLTQ0LjkyIDIzLjA5MSAtNDAuMjU3IDIxLjM4MSBDLTQwLjA5MiAyMS4yMTYgLTQwLjA5MiAyMS4yMTYgLTM5LjI1NyAyMC4zODEgQy0zOS41ODcgMjAuMDUxIC0zOS41ODcgMjAuMDUxIC00MS4yNTcgMTguMzgxIEMtMjYuNjU3IDEyLjcxOSAtMTMuMTE3IDEwLjIwMyAyLjQ5MyAxMC4xOTQgQzMuNTk2IDEwLjE4MSA0LjcgMTAuMTY5IDUuODM3IDEwLjE1NiBDMTYuNjUyIDEwLjEzNyAyNi42ODcgMTEuNzg5IDM2Ljk5MyAxNS4wMDYgQzM3Ljc1IDE1LjIzNSAzOC41MDYgMTUuNDY1IDM5LjI4NiAxNS43MDEgQzQxLjEwNyAxNi4yNTUgNDIuOTI1IDE2LjgxNyA0NC43NDMgMTcuMzgxIEM0NC43NDMgMTguMDQxIDQ0Ljc0MyAxOC43MDEgNDQuNzQzIDE5LjM4MSBDNDUuMjcgMTkuNDg3IDQ1Ljc5NyAxOS41OTIgNDYuMzQxIDE5LjcwMSBDNTguMDE4IDIzLjAwNSA2Ny4wMTYgMzAuMzIzIDc1Ljc0MyAzOC4zODEgQzc2LjEyNCAzOC43MSA3Ni4xMjQgMzguNzEgNzguMDUyIDQwLjM3MyBDODYuNjM3IDQ4LjE3MiA5MS41NjkgNTkuMjI0IDk1LjczNSA2OS44NTggQzk2LjYzMyA3Mi4xMDUgOTcuNjI2IDc0LjIzNyA5OC43NDMgNzYuMzgxIEM5OC4wMzcgNjkuMzIyIDk2Ljk2MSA2Mi4zNjkgOTUuNzQzIDU1LjM4MSBDOTUuMDgzIDU1LjM4MSA5NC40MjMgNTUuMzgxIDkzLjc0MyA1NS4zODEgQzkzLjI0OCA1NC4yODggOTIuNzUzIDUzLjE5NSA5Mi4yNDMgNTIuMDY5IEM4OS44NjMgNDcuMjMgODYuNjY3IDQzLjEzIDgzLjM1MiAzOC44OTcgQzgxLjc0MyAzNi4zODEgODEuNzQzIDM2LjM4MSA4MS43NDMgMzIuMzgxIEM3NS40MTggMjQuNjI3IDY2LjQzMSAxOS45NzEgNTcuNzQzIDE1LjM4MSBDNTcuMDM1IDE0Ljk4MSA1Ni4zMjggMTQuNTgyIDU1LjU5OCAxNC4xNyBDMzguNzMyIDQuOTg0IDE5Ljk3IDMuMzI3IDEuMTggMi44MTkgQy0wLjMyIDIuNzc1IC0xLjgyMSAyLjczMiAtMy4zMjIgMi42ODggQy02Ljk2NyAyLjU4MiAtMTAuNjEyIDIuNDggLTE0LjI1NyAyLjM4MSBDLTEwLjYzOCAtMS4yMzggLTQuOTAyIDAuMDAyIDAgMCBaICIgZmlsbD0iI0REODk5NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODQ0LjI1NzA0OTU2MDU0NjksNDIuNjE4OTU3NTE5NTMxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjcyNyAwLjA0NCAxLjQ1NCAwLjA4OCAyLjIwMyAwLjEzMyBDOS41MTcgMS4xMyAxNC4zMzIgNS40OTkgMTkgMTEgQzI0LjYzNyAyMC40NTEgMjUuMTgyIDMyLjM5NiAyNS45MzggNDMuMTI1IEMyOC44MDYgNzkuNjAxIDM1LjgyNiAxMDguMTkxIDU0IDE0MCBDNTQuNDEgMTQwLjcyIDU0LjgyMSAxNDEuNDQgNTUuMjQ0IDE0Mi4xODIgQzU5LjM3OSAxNDkuMzgyIDYzLjgyOSAxNTYuMzA0IDY4LjU2MiAxNjMuMTI1IEM3Ni4zMjUgMTc0LjMyMSA4Mi45NTQgMTg0LjgyNyA4NyAxOTggQzg3LjIzNSAxOTguNjkyIDg3LjQ2OSAxOTkuMzg0IDg3LjcxMSAyMDAuMDk4IEM5MS42MTYgMjEyLjk3MiA4OS43NCAyMjUuOTEgODcuNDc0IDIzOC44NjMgQzg2LjE5MyAyNDYuMjAxIDg1LjM2NiAyNTIuOTU0IDg2LjU2MiAyNjAuMzc1IEM4NyAyNjQgODcgMjY0IDg2IDI2NiBDODUuMzQgMjY2IDg0LjY4IDI2NiA4NCAyNjYgQzgyLjc1NSAyNjkuODQ4IDgyLjg1NiAyNzMuNjkgODIuODY3IDI3Ny42ODggQzgyLjg2NyAyNzguMDU3IDgyLjg2NyAyNzguMDU3IDgyLjg2NCAyNzkuOTI4IEM4Mi44NjQgMjgxLjQ4OCA4Mi44NjUgMjgzLjA0OCA4Mi44NyAyODQuNjA4IEM4Mi44NzUgMjg2Ljk5MiA4Mi44NyAyODkuMzc1IDgyLjg2MyAyOTEuNzU4IEM4Mi44NjQgMjkzLjI3NiA4Mi44NjUgMjk0Ljc5NCA4Mi44NjcgMjk2LjMxMiBDODIuODY2IDI5Ni42NjggODIuODY2IDI5Ni42NjggODIuODYxIDI5OC40NjYgQzgyLjg3NyAzMDEuNzg3IDgyLjk3MiAzMDQuODI0IDg0IDMwOCBDODQuMzMgMzA3LjM0IDg0LjY2IDMwNi42OCA4NSAzMDYgQzg1LjY2IDMwNiA4Ni4zMiAzMDYgODcgMzA2IEM4Ny4zMyAzMDcuNjUgODcuNjYgMzA5LjMgODggMzExIEM5MCAzMTAgOTAgMzEwIDkxIDMwOCBDOTMgMzEwIDkzIDMxMCA5My4xODggMzEzLjEyNSBDOTMgMzE3IDkzIDMxNyA5Mi4xODggMzIwLjUgQzkxLjQ1OSAzMjUuNDYgOTMuMzc0IDMyOS44ODIgOTUuMDgzIDMzNC40NTcgQzk2LjY1OCAzMzguNjk4IDk3LjUwNiAzNDIuNTM1IDk4IDM0NyBDOTguNjYgMzQ3IDk5LjMyIDM0NyAxMDAgMzQ3IEMxMDAuMjQyIDM0Ny41MzEgMTAwLjQ4NSAzNDguMDYyIDEwMC43MzQgMzQ4LjYwOSBDMTAyLjcyMiAzNTIuNzk4IDEwNC41NzggMzU1LjgwNiAxMDggMzU5IEMxMDkuMTI1IDM2MSAxMDkuMTI1IDM2MSAxMTAgMzYzIEMxMTAuMzQ0IDM2My42MDEgMTEwLjY4OCAzNjQuMjAxIDExMS4wNDMgMzY0LjgyIEMxMTIuMTUzIDM2Ny4zNDkgMTEyLjIzNSAzNjkuMTI0IDExMi4xODggMzcxLjg3NSBDMTEyLjE3NyAzNzIuNzU3IDExMi4xNjcgMzczLjYzOCAxMTIuMTU2IDM3NC41NDcgQzExMiAzNzcgMTEyIDM3NyAxMTEuMTg4IDM4MC4xMjUgQzExMC45MyAzODQuMDcyIDExMi41NDQgMzg2LjAxIDExNC43NzMgMzg5LjE2OCBDMTE2Ljc2NyAzOTIuMTQ2IDExNy4xMTIgMzk0LjU3NiAxMTYuOTkyIDM5OC4wNTUgQzExNi45NzUgMzk4LjgzNSAxMTYuOTU5IDM5OS42MTQgMTE2Ljk0MSA0MDAuNDE4IEMxMTYuODk3IDQwMi4wNDggMTE2Ljg0NSA0MDMuNjc5IDExNi43ODUgNDA1LjMwOSBDMTE2LjY3MyA0MTEuNDkxIDExNi42NzMgNDExLjQ5MSAxMTguNTA0IDQxNC4zNDQgQzEyMS4wMDkgNDE4Ljc5MiAxMjAuMjI2IDQyMy42MjYgMTIwLjA2MiA0MjguNjI1IEMxMjAuMDAzIDQzMC43IDExOS45NTEgNDMyLjc3NiAxMTkuOTEgNDM0Ljg1MiBDMTE5Ljg4MSA0MzUuNzY4IDExOS44NTEgNDM2LjY4NCAxMTkuODIxIDQzNy42MjcgQzEyMCA0NDAgMTIwIDQ0MCAxMjIgNDQzIEMxMjIuMTM3IDQ0Ni4wMTYgMTIxLjk5NiA0NDguOTc2IDEyMS44NzUgNDUxLjk5MiBDMTIyLjAwNiA0NTUuMTQ1IDEyMi43ODMgNDU3LjEyMiAxMjQgNDYwIEMxMjQuMjY2IDQ2Mi4zMTYgMTI0LjI2NiA0NjIuMzE2IDEyNC4yNSA0NjQuNTYyIEMxMjQuMjUzIDQ2NC45MzQgMTI0LjI1MyA0NjQuOTM0IDEyNC4yNjYgNDY2LjgxNiBDMTIzLjk2OSA0NjkuMjU2IDEyMy4xNDMgNDcwLjg0NCAxMjIgNDczIEMxMjEuNzUgNDc1LjYyNSAxMjEuNzUgNDc1LjYyNSAxMjIgNDc4IEMxMjIuNjYgNDc4LjY2IDEyMy4zMiA0NzkuMzIgMTI0IDQ4MCBDMTI0LjcyNyA0ODMuMSAxMjQuNjgzIDQ4NS44OTUgMTI0IDQ4OSBDMTIyLjM0NiA0OTEuMjA3IDEyMC41MDcgNDkzLjA1NSAxMTguNTYyIDQ5NS4wMDggQzExNi43NDYgNDk3LjMyMyAxMTYuNSA0OTguNTI5IDExNi41IDUwMS40MzggQzExNyA1MDUgMTE3IDUwNSAxMTggNTA2IEMxMjIuNzE2IDUwNS43NDMgMTI2LjE4MSA1MDQuOTk5IDEzMC40MzggNTAyLjk3MyBDMTM2Ljc4NiA1MDAuMzczIDE0Mi43ODYgNTAwLjQ4MiAxNDkuNTYyIDUwMC42MjUgQzE1MC4xNDYgNTAwLjYyNiAxNTAuMTQ2IDUwMC42MjYgMTUzLjEgNTAwLjYyOSBDMTYxLjM3MiA1MDAuNzEzIDE2OS4xNDggNTAxLjI2NiAxNzYuNjI1IDUwNS4wNjIgQzE4MC40ODcgNTA2Ljg4OCAxODMuNzU0IDUwNy42MzkgMTg4IDUwOCBDMTg4IDUwOC42NiAxODggNTA5LjMyIDE4OCA1MTAgQzE4Mi4zMDggNTEwLjMxIDE3OC4xOTMgNTA5LjY0IDE3Mi44ODMgNTA3LjU1OSBDMTcxIDUwNyAxNzEgNTA3IDE2OSA1MDggQzE2Ny4xMiA1MDcuNTAxIDE2NS4yNDEgNTA3LjAwMSAxNjMuMzYzIDUwNi40OTggQzE1OS4xMiA1MDUuNjA0IDE1NC44ODEgNTA1LjcxMyAxNTAuNTYyIDUwNS43NSBDMTQ5LjY3MiA1MDUuNzQyIDE0OC43ODIgNTA1LjczNSAxNDcuODY1IDUwNS43MjcgQzE0MC42MDggNTA1Ljc0OCAxMzQuMDc0IDUwNi41OTggMTI3LjQzOCA1MDkuNjI1IEMxMjMuMDkzIDUxMS4zNjMgMTIwLjY1MyA1MTEuNTI1IDExNiA1MTEgQzExMi44NDMgNTA5LjIxNSAxMTEuNDE2IDUwNy44NzMgMTA5Ljg1OSA1MDQuNjA1IEMxMDguNjA4IDQ5OS4zNTYgMTA4Ljk3NiA0OTQuMzA5IDEwOS4xMjUgNDg4LjkzOCBDMTA5Ljc2NSA0MzYuODQ0IDk3Ljc4MyAzODMuMjggODIuMTQ4IDMzMy45NDUgQzgxLjkwMyAzMzMuMTcxIDgxLjY1OSAzMzIuMzk4IDgxLjQwNiAzMzEuNiBDODAuMjA2IDMyNy44MTMgNzguOTk2IDMyNC4wMyA3Ny43NjkgMzIwLjI1MiBDNzAuNDk3IDI5Ny42NzggNjYuNzY4IDI3NS4wMjMgNzMuNDY5IDI1MS44MTYgQzgwLjI0NyAyMjguMTk2IDgwLjAzMSAyMDguNzM2IDY4LjExIDE4Ni45NjUgQzYzLjMxNSAxNzguNDc4IDU3LjcxMyAxNzAuNTU2IDUyLjA2MiAxNjIuNjI1IEMzOC4yMDggMTQzLjE1NSAyMy44NTYgMTIxLjA1NyAyMCA5NyBDMTkuODQgOTYuMDU0IDE5LjY4IDk1LjEwOCAxOS41MTYgOTQuMTMzIEMxNy4wMjEgNzguNjc1IDE1LjYwMyA2My4zNzcgMTQuODk2IDQ3Ljc1NCBDMTMuNzE4IDIyLjI4NiAxMy43MTggMjIuMjg2IDUuMTE3IDE0LjIzOCBDMy44ODUgMTMuMjA4IDIuNjMyIDEyLjIwMSAxLjM1NSAxMS4yMjcgQzAuOTA4IDEwLjgyMiAwLjQ2MSAxMC40MTcgMCAxMCBDMCA5LjM0IDAgOC42OCAwIDggQy0wLjk5IDggLTEuOTggOCAtMyA4IEMtMyA3LjM0IC0zIDYuNjggLTMgNiBDLTYuNTAxIDQuODg0IC05LjU0MiA1LjAwNSAtMTMuMTkxIDUuMjI3IEMtMTQuMzgzIDUuMjg4IC0xNS41NzUgNS4zNSAtMTYuODAzIDUuNDE0IEMtMTkuMzE0IDUuNTU1IC0yMS44MjQgNS43MDMgLTI0LjMzNCA1Ljg1OSBDLTI0LjkyOSA1Ljg4OSAtMjQuOTI5IDUuODg5IC0yNy45NDEgNi4wMzkgQy0yOS4wMzEgNi4xMDMgLTMwLjEyMSA2LjE2NyAtMzEuMjQ0IDYuMjMzIEMtMzQgNiAtMzQgNiAtMzUuODc5IDQuNDk4IEMtMzYuMjQ5IDQuMDAzIC0zNi42MTkgMy41MDkgLTM3IDMgQy0zNi41NDggMi45NyAtMzYuNTQ4IDIuOTcgLTM0LjI2MiAyLjgxNiBDLTMzLjA4MiAyLjczMyAtMzEuOTAzIDIuNjQ5IC0zMC42ODggMi41NjIgQy0zMC4xMDIgMi41MjIgLTMwLjEwMiAyLjUyMiAtMjcuMTM3IDIuMzE2IEMtMjQgMiAtMjQgMiAtMjEgMSBDLTE0LjA2NSAwLjE1NyAtNi45ODQgLTAuNDMzIDAgMCBaICIgZmlsbD0iI0VCQTdBQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzM0LDEzNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNzE3IDIuMzE4IDEuMzgyIDQuNjUzIDIgNyBDNS4xMjcgOS44MjUgOC41NiAxMC4zNzkgMTIuNTYyIDExLjMxMiBDMTYuNTYxIDEyLjMzOSAxNy43MzEgMTIuNjk4IDIwLjU2MiAxNS44NzUgQzIxLjAzNyAxNi45MDYgMjEuNTExIDE3LjkzOCAyMiAxOSBDMjIuNDEzIDE5Ljg0NiAyMi44MjUgMjAuNjkxIDIzLjI1IDIxLjU2MiBDMjQuMDUyIDI0LjE3IDI0LjE1NSAyNi4yODggMjQgMjkgQzI0LjY2IDI5LjMzIDI1LjMyIDI5LjY2IDI2IDMwIEMyNS45NzkgMzEuMDkzIDI1Ljk1OSAzMi4xODYgMjUuOTM4IDMzLjMxMiBDMjYgMzcgMjYgMzcgMjcgNDAgQzI2LjIxNiA0MC40MzMgMjUuNDMzIDQwLjg2NiAyNC42MjUgNDEuMzEyIEMyMiA0MyAyMiA0MyAyMCA0NiBDMTkuMzQgNDYgMTguNjggNDYgMTggNDYgQzE4IDQ2LjY2IDE4IDQ3LjMyIDE4IDQ4IEMxNy42OCA0OC4xNDQgMTcuNjggNDguMTQ0IDE2LjA2MiA0OC44NzUgQzE0IDUwIDE0IDUwIDEzIDUyIEMxMi4zNjIgNTIuMjczIDExLjcyNCA1Mi41NDcgMTEuMDY2IDUyLjgyOCBDOC4zMTYgNTQuMzg4IDcuOTY5IDU1LjgwMiA2LjkzOCA1OC43NSBDNi42IDU5LjY0NiA2LjI2MiA2MC41NDIgNS45MTQgNjEuNDY1IEM1LjIxMiA2My40MTMgNC41MTEgNjUuMzYzIDMuODEyIDY3LjMxMiBDLTAuMDcgNzMuMDcgLTcuMzg5IDc1LjY3OCAtMTQgNzcgQy0xOC44NDUgNzcuNDM3IC0yMi41MTQgNzYuODQxIC0yNyA3NSBDLTMxLjEzNSA3NC42MTcgLTMzLjU1NyA3NC44MDMgLTM3LjM3NSA3Ni41IEMtNDQuODA5IDc5LjU3NiAtNTAuNjY3IDc4LjEzNiAtNTcuOTM0IDc1LjE2OCBDLTYwIDc0IC02MCA3NCAtNjIgNzEgQy02Mi45OSA3MS4xNjUgLTYzLjk4IDcxLjMzIC02NSA3MS41IEMtNzMuMzczIDcyLjYyNyAtNzguNTQzIDcxLjkzNiAtODYgNjggQy04Ny4xMTQgNjcuNDg0IC04OC4yMjcgNjYuOTY5IC04OS4zNzUgNjYuNDM4IEMtOTIuODMyIDYzLjIyOCAtOTMuMzc3IDYwLjI4MSAtOTQuMzU5IDU1Ljc1NCBDLTk0Ljk5NSA1My4wMjEgLTk1Ljg5NyA1MC41NzYgLTk3IDQ4IEMtOTcuNjYgNDguOTkgLTk4LjMyIDQ5Ljk4IC05OSA1MSBDLTk5LjU3MiA0NC4xMzkgLTk3Ljc3NiAzOS41NzUgLTkzLjU2MiAzNC4xNDggQy04OS40NjUgMjkuNjc3IC04NC44NTQgMjcuMjA1IC03OS40OTYgMjQuNDY1IEMtNzYuMjE5IDIyLjU0MiAtNzQuMzgzIDE5LjkzMyAtNzIgMTcgQy02NS41NDggMTIuNDc2IC01OS4zMDggOS4yNTMgLTUxLjQ4MSA4LjA2MiBDLTQ0LjA4NiA2LjkzMiAtMzguMjg0IDQuOTUxIC0zMS42NTIgMS4zNjMgQy0yMi42MjYgLTMuMjc2IC05LjI2NSAtNC4yMDcgMCAwIFogIiBmaWxsPSIjRjJDN0M1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDYsMjA4KSIvPg0KPHBhdGggZD0iTTAgMCBDMjAuMzE3IC0wLjQ1NCAyMC4zMTcgLTAuNDU0IDI2IDIgQzI5IDUuMzI2IDI5IDUuMzI2IDI5IDggQzI5LjMzIDguMzMgMjkuMzMgOC4zMyAzMSAxMCBDMzEgMTAuOTkgMzEgMTEuOTggMzEgMTMgQzMxLjMyMiAxMi45NzcgMzEuMzIyIDEyLjk3NyAzMi45NDkgMTIuODU5IEM0Mi4wNDggMTIuNDk2IDUxLjIyOSAxNC4wNjYgNTguNzUgMTkuNSBDNjIuNjg2IDIyLjI1NSA2Ni43NTEgMjIuOTc5IDcxLjM3NSAyMy45MzggQzgxLjgzOSAyNi4xNjIgODguNDMyIDMwLjE3NCA5NS43MyAzNy45OTIgQzk4LjQ4NiA0MC40MyAxMDEuMzQ1IDQxLjkwNiAxMDQuNjI1IDQzLjU2MiBDMTEzLjEwMSA0Ny45MTMgMTE3LjAxOCA1Mi41NzggMTIwLjMyIDYxLjQ4OCBDMTIxLjMwOCA2NS4xMzcgMTIxLjI3OCA2OC4yNDIgMTIxIDcyIEMxMjAuNjcgNzIgMTIwLjM0IDcyIDEyMCA3MiBDMTE5LjkwOSA3MS42MDIgMTE5LjkwOSA3MS42MDIgMTE5LjQ0OSA2OS41ODYgQzExNy40MzMgNjEuMDg2IDExNS42MDIgNTUuMDExIDEwOSA0OSBDMTA2LjkxNCA0Ny44MjUgMTA0Ljc4NSA0Ni43MjEgMTAyLjYyNSA0NS42ODggQzk4LjQgNDMuNTExIDk1LjM0OSA0MS43MDQgOTIuNDM4IDM3LjkzOCBDODYuMjc0IDMwLjExOSA3Ny4zNTMgMjcuODIgNjcuODgzIDI2LjYyMSBDNjMuNzggMjUuNzM3IDYwLjc5MiAyMy43NDkgNTcuMzIgMjEuNDYxIEM1MS4xMSAxNy41NTEgNDQuNDEgMTUuODY1IDM3LjE0MSAxNS45MDIgQzM2LjAyNiAxNS45MDYgMzQuOTExIDE1LjkwOSAzMy43NjIgMTUuOTEyIEMzMy4xODIgMTUuOTE2IDMzLjE4MiAxNS45MTYgMzAuMjUgMTUuOTM4IEMyOS4wNzYgMTUuOTQyIDI3LjkwMSAxNS45NDcgMjYuNjkxIDE1Ljk1MSBDMjMuNzk0IDE1Ljk2MyAyMC44OTcgMTUuOTc5IDE4IDE2IEMxOCAxNi42NiAxOCAxNy4zMiAxOCAxOCBDMTguNjYgMTggMTkuMzIgMTggMjAgMTggQzE4LjQ3NSAyMi4xMTcgMTUuNTUzIDI0LjU5NyAxMiAyNyBDOC40NjMgMjguNTcyIDUuMzczIDI5LjA2MSAxLjU2MiAyOS4zMTIgQy0zLjM0MyAyOS44MjUgLTYuNzE2IDMxLjI0NyAtMTAgMzUgQy0xNC45MTUgNDMuOTY0IC0xNS45MSA1My45MjcgLTE1IDY0IEMtMTMuMjE4IDY3Ljk3NCAtMTEuODQ3IDY5LjQ0MiAtOC4yNSA3MS44MTIgQy00LjQxIDczLjIxNiAtMS4wNjcgNzMuNjQ5IDMgNzQgQzMuMTI0IDc0LjYzOSAzLjI0OCA3NS4yNzkgMy4zNzUgNzUuOTM4IEMzLjU4MSA3Ni45NDggMy43ODcgNzcuOTU5IDQgNzkgQzQuMDYxIDc5LjM1NiA0LjA2MSA3OS4zNTYgNC4zNzEgODEuMTYgQzUuMzI3IDg2LjIyOCA2LjU5NyA4OS4wMSAxMCA5MyBDOS44MzUgOTMuNDk1IDkuODM1IDkzLjQ5NSA5IDk2IEM5LjU1NyA5Ni4wODIgMTAuMTE0IDk2LjE2NSAxMC42ODggOTYuMjUgQzEzIDk3IDEzIDk3IDE1LjEyNSA5OC44NzUgQzE5LjA4NCAxMDEuODAxIDIzLjI3NiAxMDIuNzg5IDI4IDEwNCBDMjYuNzQ1IDEwMS40ODkgMjUuNDk5IDEwMS4xMjkgMjMgMTAwIEMyMyA5OS42NyAyMyA5OS4zNCAyMyA5OSBDMjUuMTg4IDk4LjYyNSAyNS4xODggOTguNjI1IDI4IDk5IEMzMC42MjUgMTAxLjg3NSAzMC42MjUgMTAxLjg3NSAzMyAxMDUgQzMzLjQ5NSAxMDUuMzMgMzMuNDk1IDEwNS4zMyAzNiAxMDcgQzM1LjY3IDEwOS45NyAzNS4zNCAxMTIuOTQgMzUgMTE2IEMzOS4yMDcgMTE4LjEwMyA0Mi4xOTQgMTE4LjM0NyA0Ni43NSAxMTguMzEyIEM0Ny4xMTEgMTE4LjMxMSA0Ny4xMTEgMTE4LjMxMSA0OC45MzkgMTE4LjMwNiBDNTMuNDc4IDExOC4yMjEgNTYuODk3IDExNy42NiA2MC45NDkgMTE1LjcxOSBDNjMuNzk2IDExNC43MjEgNjYuNDkzIDExNC43IDY5LjUgMTE0LjU2MiBDNzUuMjQ2IDExNC4yMzYgNzkuMiAxMTMuMTI1IDg0IDExMCBDODQuODI1IDEwOS41MjYgODUuNjUgMTA5LjA1MSA4Ni41IDEwOC41NjIgQzg4IDEwNyA4OCAxMDcgODggMTA0LjY4OCBDODggMTAwLjg4OCA4OS44MzggOTkuMDUzIDkyIDk2IEM5Mi43MTYgOTQuMzU0IDkzLjQwMyA5Mi42OTMgOTQgOTEgQzk0LjY2IDkxLjY2IDk1LjMyIDkyLjMyIDk2IDkzIEM5Ni44MjUgOTIuMDEgOTYuODI1IDkyLjAxIDEwMSA4NyBDMTAxLjY2IDg3LjMzIDEwMi4zMiA4Ny42NiAxMDMgODggQzEwMi42NyA4OC45OSAxMDIuMzQgODkuOTggMTAyIDkxIEMxMDIuOTkgOTAuNjcgMTAzLjk4IDkwLjM0IDEwNSA5MCBDMTAzLjQzOSA5My44MzEgMTAwLjg5MiA5Ni4xMDggOTggOTkgQzk3LjY3IDk5Ljk5IDk3LjM0IDEwMC45OCA5NyAxMDIgQzk2LjY3IDEwMi4xNjUgOTYuNjcgMTAyLjE2NSA5NSAxMDMgQzEwMC40MzUgMTAyLjg2NCAxMDMuMjkyIDEwMC42NDkgMTA3LjExMyA5Ny4wOSBDMTEwLjEzOCA5My43NCAxMTIuMDYgOTAuMDQ3IDExNCA4NiBDMTE0LjcyOSA4NC41NjIgMTE1LjQ1OCA4My4xMjUgMTE2LjE4OCA4MS42ODggQzExNi43OTMgODAuNDU5IDExNy4zOTcgNzkuMjMgMTE4IDc4IEMxMTguNjY2IDc2LjY2NiAxMTkuMzMyIDc1LjMzMyAxMjAgNzQgQzExOS43NDYgODEuODY1IDExNy40MTUgODYuNTc0IDExMyA5MyBDMTEyLjUzMyA5My43MzcgMTEyLjA2NyA5NC40NzUgMTExLjU4NiA5NS4yMzQgQzEwNy4wMjIgMTAyLjAxNiAxMDEuMTU0IDEwNS4xMjMgOTMuNDM4IDEwNy40MzggQzg5LjE2NSAxMDguNzMzIDg2LjI4NyAxMTAuODk2IDgyLjgxNiAxMTMuNjQxIEM3OC42MzQgMTE2Ljc3MSA3NC40OSAxMTcuMDY0IDY5LjQzOCAxMTcuMzc1IEM2NC43ODkgMTE3LjY3MyA2MC45NSAxMTguNTc0IDU2LjU2MiAxMjAuMTI1IEM0Ni45MjkgMTIzLjMwNSAzOS4xMjIgMTIxLjkzMiAzMCAxMTggQzI3LjU0NyAxMTcuNjY4IDI1LjA4NyAxMTcuMzgxIDIyLjYyNSAxMTcuMTI1IEMxMi44MTkgMTE1LjkzNyA3LjE2NiAxMTIuMzM3IDAuMDQzIDEwNS43NTQgQy0yLjA5MyAxMDMuOTIgLTQuMjk2IDEwMi40ODIgLTYuNjg4IDEwMSBDLTE0LjAxNSA5Ni4yMiAtMTYuNjk3IDkwLjI1OCAtMTkgODIgQy0xOS4yNDggODIuODA0IC0xOS40OTUgODMuNjA5IC0xOS43NSA4NC40MzggQy0yMSA4NyAtMjEgODcgLTIzIDg3Ljg3NSBDLTI1IDg4IC0yNSA4OCAtMjcgODcgQy0yNy42NiA4OC42NSAtMjguMzIgOTAuMyAtMjkgOTIgQy0zMi43MzUgOTEuNTAyIC0zNC44MTIgOTEuMTI1IC0zOCA4OSBDLTM4LjI0OCA4OS45NjkgLTM4LjQ5NSA5MC45MzkgLTM4Ljc1IDkxLjkzOCBDLTQwIDk1IC00MCA5NSAtNDEuODc1IDk2LjEyNSBDLTQ0IDk2IC00NCA5NiAtNDYuMTI1IDk0LjI1IEMtNDggOTIgLTQ4IDkyIC01MCA4OSBDLTUwLjY2IDg5LjE2NSAtNTAuNjYgODkuMTY1IC01NCA5MCBDLTU0LjM5IDgyLjQwMiAtNTMuNjA4IDc2LjE1NSAtNTEgNjkgQy01MC4zNCA2OS4zMyAtNDkuNjggNjkuNjYgLTQ5IDcwIEMtNDguMzc1IDczLjA2MiAtNDguMzc1IDczLjA2MiAtNDggNzYgQy00Ny4zNCA3NiAtNDYuNjggNzYgLTQ2IDc2IEMtNDYgNzEuMzggLTQ2IDY2Ljc2IC00NiA2MiBDLTQ0LjY4IDYzLjY1IC00My4zNiA2NS4zIC00MiA2NyBDLTQxLjAxIDY3LjY2IC00MC4wMiA2OC4zMiAtMzkgNjkgQy0zOSA2Ni4zNiAtMzkgNjMuNzIgLTM5IDYxIEMtMzguMDEgNjEgLTM3LjAyIDYxIC0zNiA2MSBDLTM2LjY2IDU1LjcyIC0zNy4zMiA1MC40NCAtMzggNDUgQy0zNC4wNzggNDYuOTYxIC0zMS4zNDggNDkuMjEgLTI4IDUyIEMtMjYuNjgyIDUyLjY5NyAtMjUuMzUxIDUzLjM3MSAtMjQgNTQgQy0yNi41ODQgNDguMzE1IC0yOS41NDYgNDMuODI1IC0zMy42MDkgMzkuMDc4IEMtMzUgMzcgLTM1IDM3IC0zNSAzMyBDLTI4LjAzOSAzMy4zODcgLTIzLjA2MSAzNS42MzQgLTE3IDM5IEMtMTguOTk5IDMzLjQ3NCAtMjEuNzQ5IDI5LjU3MiAtMjUuNTc0IDI1LjExMyBDLTI3IDIzIC0yNyAyMyAtMjcgMTkgQy0xNi45MjQgMTguNTM0IC03Ljc4OCAxOS44ODkgMiAyMiBDLTMuMjAzIDE2LjY0NiAtMy4yMDMgMTYuNjQ2IC02LjMxMiAxNC43NSBDLTcuMTk5IDE0LjE3MyAtOC4wODYgMTMuNTk1IC05IDEzIEMtOSAxMi42NyAtOSAxMi4zNCAtOSAxMiBDLTMuMDg3IDExLjc0MyAyLjIzOSAxMi43MDIgOCAxNCBDNy40MDIgMTMuNDAyIDYuODA0IDEyLjgwNCA2LjE4OCAxMi4xODggQzQuNDU4IDEwLjQ1OCAyLjcyOSA4LjcyOSAxIDcgQzguODE5IDcuNDY2IDE2LjM2NCA4LjIyNSAyNCAxMCBDMjIuMDIgOS4wMSAyMC4wNCA4LjAyIDE4IDcgQzE4IDYuNjcgMTggNi4zNCAxOCA2IEMxOS4xNTUgNS44MzUgMTkuMTU1IDUuODM1IDI1IDUgQzE2LjcyMiAzLjE2OSA4LjQwNiAyLjA1MyAwIDEgQzAgMC42NyAwIDAuMzQgMCAwIFogIiBmaWxsPSIjRDlBMUEyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMTAsMTg5KSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjMzIDAgMC42NiAwIDEgQy0xLjI2NyAxLjEzMyAtMi41MzQgMS4yNjYgLTMuODQgMS40MDIgQy01LjUzOSAxLjU4MSAtNy4yMzggMS43NTkgLTguOTM4IDEuOTM4IEMtOS43NjggMi4wMjUgLTEwLjU5OSAyLjExMiAtMTEuNDU1IDIuMjAxIEMtMTYuOTcyIDIuNzgxIC0yMi40ODcgMy4zODIgLTI4IDQgQy0yOCA0LjY2IC0yOCA1LjMyIC0yOCA2IEMtMzAuMzk1IDYuNjQ4IC0zMi43OTEgNy4yOTMgLTM1LjE4OCA3LjkzOCBDLTM1Ljg2MSA4LjEyIC0zNi41MzUgOC4zMDIgLTM3LjIyOSA4LjQ5IEMtNDAuMTA5IDkuMjYzIC00Mi45MDMgOS45ODcgLTQ1Ljg2MyAxMC4zNzkgQy00Ni41NjggMTAuNTg0IC00Ny4yNzQgMTAuNzg5IC00OCAxMSBDLTQ4LjcwNCAxMi4zMTQgLTQ5LjM2NyAxMy42NSAtNTAgMTUgQy01Mi4yODUgMTYuNjQxIC01Mi4yODUgMTYuNjQxIC01NS4wNjIgMTguMjUgQy01OS45NyAyMS4yMjcgLTY0LjA3NCAyNC41NDMgLTY4LjIyMyAyOC40OTYgQy03MCAzMCAtNzAgMzAgLTcyIDMwIEMtNzIuMTI0IDMwLjUzNiAtNzIuMjQ4IDMxLjA3MyAtNzIuMzc1IDMxLjYyNSBDLTczLjgxNSAzNy4wOTcgLTc1LjUzNCA0MS40NTEgLTc5IDQ2IEMtNzkuNjYgNDYgLTgwLjMyIDQ2IC04MSA0NiBDLTg3Ljk5NiA1Ny4yNTUgLTg2Ljk5OCA3OC45ODEgLTg0LjEyOSA5MS41MzkgQy04MC41MyAxMDQuMjEyIC03Mi44MzkgMTE0LjY1NyAtNjEuMzU1IDEyMS4xMDIgQy01MS4zMDUgMTI2LjQ3NyAtNDEuMzU2IDEyOS43MSAtMzAgMTMxIEMtMzAgMTMxLjY2IC0zMCAxMzIuMzIgLTMwIDEzMyBDLTI4LjczNSAxMzMuMTEgLTI3LjQ3MSAxMzMuMjE5IC0yNi4xNjggMTMzLjMzMiBDLTI0LjUwOCAxMzMuNDkxIC0yMi44NDggMTMzLjY1MiAtMjEuMTg4IDEzMy44MTIgQy0yMC43NzEgMTMzLjg0OCAtMjAuNzcxIDEzMy44NDggLTE4LjY2MiAxMzQuMDI1IEMtMTguMjYxIDEzNC4wNjYgLTE4LjI2MSAxMzQuMDY2IC0xNi4yMyAxMzQuMjcgQy0xNS40OTIgMTM0LjMzOCAtMTQuNzU0IDEzNC40MDYgLTEzLjk5MyAxMzQuNDc2IEMtMTEuNTgyIDEzNS4xMSAtMTAuNTkzIDEzNi4xMjQgLTkgMTM4IEMtMTEuMzEgMTM4LjMzIC0xMy42MiAxMzguNjYgLTE2IDEzOSBDLTE0LjAyIDEzOS45OSAtMTIuMDQgMTQwLjk4IC0xMCAxNDIgQy0xMy40NjUgMTQzLjE1NSAtMTUuMTA1IDE0Mi40OTQgLTE4LjUyNyAxNDEuNTQ3IEMtMjMuMjc5IDE0MC40OTYgLTI4LjE1MiAxNDAuMzA3IC0zMyAxNDAgQy0zMi4wMSAxNDAuNjE5IC0zMS4wMiAxNDEuMjM4IC0zMCAxNDEuODc1IEMtMjkuMDEgMTQyLjU3NiAtMjguMDIgMTQzLjI3OCAtMjcgMTQ0IEMtMjcgMTQ0LjY2IC0yNyAxNDUuMzIgLTI3IDE0NiBDLTMyLjQxNSAxNDYuMTE1IC0zNy42MjkgMTQ1LjY4MiAtNDMgMTQ1IEMtNDIuNjgxIDE0NS4xOTkgLTQyLjY4MSAxNDUuMTk5IC00MS4wNjYgMTQ2LjIwNyBDLTQwLjI0IDE0Ni43MzcgLTM5LjQxNCAxNDcuMjY3IC0zOC41NjIgMTQ3LjgxMiBDLTM3LjczOSAxNDguMzM1IC0zNi45MTUgMTQ4Ljg1NyAtMzYuMDY2IDE0OS4zOTUgQy0zNCAxNTEgLTM0IDE1MSAtMzMgMTU0IEMtMzcuOTQ5IDE1NC4xNzcgLTQxLjgzNSAxNTMuODY5IC00Ni42MzcgMTUyLjUxMiBDLTUxLjY3IDE1MS40MjIgLTU2Ljg2OSAxNTEuMjk3IC02MiAxNTEgQy02MC4wMDEgMTU2LjUyNiAtNTcuMjUxIDE2MC40MjggLTUzLjQyNiAxNjQuODg3IEMtNTIgMTY3IC01MiAxNjcgLTUyIDE3MSBDLTU4IDE2OSAtNjQgMTY3IC03MCAxNjUgQy02OC4yNjggMTcwLjA4MSAtNjUuMjQxIDE3NC4wODQgLTYyLjEwMiAxNzguMzU5IEMtNTkgMTgyLjY4OSAtNTkgMTgyLjY4OSAtNTkgMTg2IEMtNjUuMDQ0IDE4NC42NCAtNjguNjM1IDE4MS4xNDMgLTczIDE3NyBDLTczIDE3OS4zMSAtNzMgMTgxLjYyIC03MyAxODQgQy03NS4wNzQgMTgwLjg4OSAtNzUuMzI3IDE3OS43MTIgLTc1LjYzMyAxNzYuMTEzIEMtNzUuNzE3IDE3NS4xNzUgLTc1LjggMTc0LjIzOCAtNzUuODg3IDE3My4yNzEgQy03NS45NjUgMTcyLjI5NSAtNzYuMDQ0IDE3MS4zMTkgLTc2LjEyNSAxNzAuMzEyIEMtNzYuMjExIDE2OS4zMjQgLTc2LjI5OCAxNjguMzM2IC03Ni4zODcgMTY3LjMxOCBDLTc2LjU5OSAxNjQuODc5IC03Ni44MDMgMTYyLjQ0IC03NyAxNjAgQy03Ny42NiAxNjAgLTc4LjMyIDE2MCAtNzkgMTYwIEMtNzkuNjczIDE1OC4yMzEgLTgwLjMzOCAxNTYuNDYgLTgxIDE1NC42ODggQy04MS4zNzEgMTUzLjcwMSAtODEuNzQzIDE1Mi43MTUgLTgyLjEyNSAxNTEuNjk5IEMtODMgMTQ5IC04MyAxNDkgLTgzIDE0NiBDLTgzLjY2IDE0NiAtODQuMzIgMTQ2IC04NSAxNDYgQy05Ni4wNyAxMzQuOTU2IC0xMDEuOTg5IDEyMC43NTcgLTEwMi4xMjUgMTA1LjI1IEMtMTAyLjA4NCAxMDQuMTc4IC0xMDIuMDQyIDEwMy4xMDUgLTEwMiAxMDIgQy0xMDEuMzQgMTAyIC0xMDAuNjggMTAyIC0xMDAgMTAyIEMtOTcuOTY2IDEwNS43MyAtOTcgMTA3LjY2OSAtOTcgMTEyIEMtOTYuMzQgMTEyIC05NS42OCAxMTIgLTk1IDExMiBDLTk0LjU4OCAxMTIuODg3IC05NC4xNzUgMTEzLjc3NCAtOTMuNzUgMTE0LjY4OCBDLTkyLjA5OSAxMTcuODEzIC05MC4yMDcgMTIwLjI2MSAtODggMTIzIEMtODggMTIzLjY2IC04OCAxMjQuMzIgLTg4IDEyNSBDLTg2LjY4IDEyNS4zMyAtODUuMzYgMTI1LjY2IC04NCAxMjYgQy04NCAxMjYuNjYgLTg0IDEyNy4zMiAtODQgMTI4IEMtODMuNzQyIDEyOC4xMTMgLTgzLjc0MiAxMjguMTEzIC04Mi40MzggMTI4LjY4OCBDLTgwLjMwMiAxMjkuODM3IC03OC41MDUgMTMxLjA2MiAtNzYuNTYyIDEzMi41IEMtNzEuNjEzIDEzNi4wNyAtNjguMTI2IDEzNy4wOTIgLTYyIDEzNyBDLTYyLjM2OSAxMzYuODQxIC02Mi4zNjkgMTM2Ljg0MSAtNjQuMjM4IDEzNi4wMzkgQy03Ni44NDUgMTMwLjI0IC04NS4zMTUgMTIyLjEwOSAtOTIgMTEwIEMtOTIuNDEgMTA5LjMgLTkyLjgyIDEwOC42IC05My4yNDIgMTA3Ljg3OSBDLTk4LjA5OSA5OS4wNjkgLTk4LjM0MiA4OS40MTQgLTk4LjMxMiA3OS41NjIgQy05OC4zMjkgNzguNTA3IC05OC4zNDUgNzcuNDUyIC05OC4zNjEgNzYuMzY1IEMtOTguMzY4IDY2LjA1NCAtOTYuMDQ2IDU3LjEzIC05MS4zMTIgNDggQy05MC45NjUgNDcuMzIxIC05MC42MTggNDYuNjQxIC05MC4yNiA0NS45NDEgQy04NS4yNDYgMzYuMzg0IC03OC45NTIgMjguMjg4IC03MSAyMSBDLTcwLjQ3NSAyMC41MDYgLTY5Ljk1MSAyMC4wMTMgLTY5LjQxIDE5LjUwNCBDLTY2LjU0MSAxNi45MzkgLTYzLjcwNCAxNS4yNDIgLTYwLjEyMSAxMy44NjMgQy01OCAxMyAtNTggMTMgLTU1LjQ3MyAxMS43MyBDLTM3LjQ5IDIuNzc1IC0yMC4wNyAtMS4zNDcgMCAwIFogIiBmaWxsPSIjRUI5QkE1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNDUsNTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjY0IDAgNS4yOCAwIDggMCBDOC45MjggNC4zMzMgOC45MjggNy42NjcgOCAxMiBDOS42NSAxMi4zMyAxMS4zIDEyLjY2IDEzIDEzIEMxNC4wODUgMzIuNTc2IDE0LjA4NSAzMi41NzYgOC43MDMgNDAuMTg4IEM3IDQyIDcgNDIgNC44MiA0My41NTkgQzMgNDUgMyA0NSAyLjYyNSA0OC4wNjIgQzEuNDYxIDU1LjM5NyAtMi41MzEgNjEuMTQyIC04LjE4OCA2NS44NzUgQy0xMy4wODMgNjkuMzg2IC0xOC4yOTQgNzEuMjA4IC0yNCA3MyBDLTI4LjUxNCA3NC41NTIgLTMyLjYyNCA3Ni4zMjYgLTM2LjgxMiA3OC42MjUgQy00NS42OTcgODMuMDk1IC01My4xODEgODIuMjQ4IC02Mi41NTEgNzkuNzQyIEMtNjYuMjUxIDc4Ljk0NiAtNjkuNjU4IDc4LjgyIC03My40MzggNzguNzUgQy04MC43OTIgNzguNDAxIC04NS41MDggNzYuMjExIC05MS44MTIgNzIuNzIzIEMtOTUuNzg2IDcwLjU3NSAtOTkuNjc3IDY5LjI2NyAtMTA0IDY4IEMtMTAzLjY3IDY3LjM0IC0xMDMuMzQgNjYuNjggLTEwMyA2NiBDLTEwNC4wMzEgNjUuNjA4IC0xMDUuMDYyIDY1LjIxNiAtMTA2LjEyNSA2NC44MTIgQy0xMTMuNzQ3IDYxLjkxNiAtMTE3LjMyMSA1Ni40NTkgLTEyMC44MTIgNDkuNSBDLTEyMS4yMDYgNDguNzU0IC0xMjEuNiA0OC4wMDcgLTEyMi4wMDYgNDcuMjM4IEMtMTI0LjkxNCA0MS42MDIgLTEyNi4xNDggMzcuMDY5IC0xMjYuMDYyIDMwLjY4OCBDLTEyNi4wNTMgMjkuODA0IC0xMjYuMDQ0IDI4LjkyMSAtMTI2LjAzNSAyOC4wMTIgQy0xMjYuMDI0IDI3LjM0OCAtMTI2LjAxMiAyNi42ODQgLTEyNiAyNiBDLTEyNS4zNCAyNiAtMTI0LjY4IDI2IC0xMjQgMjYgQy0xMjMuMzQgMjUuMzQgLTEyMi42OCAyNC42OCAtMTIyIDI0IEMtMTIxLjczMiAyNC45MjggLTEyMS40NjQgMjUuODU2IC0xMjEuMTg4IDI2LjgxMiBDLTEyMC45OTggMjcuNDQ1IC0xMjAuODA5IDI4LjA3OCAtMTIwLjYxMyAyOC43MyBDLTEyMCAzMSAtMTIwIDMxIC0xMTkuNDggMzMuNzM4IEMtMTE3Ljk0NCA0MS4wNjUgLTExNy45NDQgNDEuMDY1IC0xMTUuMjM4IDQzLjc0NiBDLTExMy4yMDYgNDUuMDUgLTExMS4yMjQgNDYuMDY1IC0xMDkgNDcgQy0xMDguMDEgNDcuNDMzIC0xMDcuMDIgNDcuODY2IC0xMDYgNDguMzEyIEMtOTkuODk5IDQ5LjcxMSAtOTQuMDg5IDQ5LjAxNSAtODggNDggQy04Ny42OTEgNDguNTk4IC04Ny4zODEgNDkuMTk2IC04Ny4wNjIgNDkuODEyIEMtODMuMDE0IDU0LjEwNiAtNzcuMTI1IDU1LjE1OCAtNzEuMzc1IDU1LjM3NSBDLTY3LjA5MSA1NS4yNDEgLTYzLjkwNyA1My43MzcgLTYwIDUyIEMtNTYuNDEgNTEuNjkxIC01My45MDQgNTEuNjI5IC01MC41NjIgNTMgQy00My43NjkgNTUuNjUxIC0zNi41MDcgNTMuNjg5IC0zMCA1MSBDLTI4LjY2IDUwLjAwOSAtMjcuMzI1IDQ5LjAxMSAtMjYgNDggQy0yNS4zNCA0OCAtMjQuNjggNDggLTI0IDQ4IEMtMjMuNzczIDQ3LjIzNyAtMjMuNTQ2IDQ2LjQ3NCAtMjMuMzEyIDQ1LjY4OCBDLTIyLjE2OCA0Mi40NzEgLTIwLjk1NSAzOS4zMzEgLTE5LjYyNSAzNi4xODggQy0xOS4yMjUgMzUuMjMyIC0xOC44MjYgMzQuMjc3IC0xOC40MTQgMzMuMjkzIEMtMTcgMzEgLTE3IDMxIC0xNC45MTQgMzAuMzA1IEMtMTQuNTk4IDMwLjI1NCAtMTQuNTk4IDMwLjI1NCAtMTMgMzAgQy0xMS43NSAyNy45MzggLTExLjc1IDI3LjkzOCAtMTEgMjYgQy0xMC4wMSAyNiAtOS4wMiAyNiAtOCAyNiBDLTggMjUuMzQgLTggMjQuNjggLTggMjQgQy00LjkxIDIwLjM4IC0yLjgyIDE4LjQxMyAyIDE4IEMzLjY1NyAxMi44MjMgMy40ODYgNy4yIDIgMiBDMS42NyAxLjY3IDEuNjcgMS42NyAwIDAgWiAiIGZpbGw9IiNEOUE0QTciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg3MiwyMzApIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjM3NSAyLjg1MSA2LjYzOSA1LjgwNSA5Ljg2NyA4LjgyIEMyOC43MzQgMjYuMzYgNDcuNzk2IDM4LjYxMyA3NC4xMTcgMzkuNzU4IEM3NS4wNDQgMzkuODAxIDc1Ljk3MSAzOS44NDQgNzYuOTI2IDM5Ljg4OSBDNzkuMTk4IDM5Ljk5NCA4MS40NyA0MC4wOTYgODMuNzQyIDQwLjE5NSBDNzkuNjczIDQyLjkwOCA3Ni41MjMgNDIuNTQgNzEuNzQyIDQyLjUwOCBDNzAuODgzIDQyLjUwMyA3MC4wMjQgNDIuNDk4IDY5LjEzOCA0Mi40OTMgQzYyLjU5NiA0Mi4zNzMgNTYuODgyIDQxLjU0NSA1MC43NDIgMzkuMTk1IEM0OS43ODMgMzguODU1IDQ4LjgyNCAzOC41MTUgNDcuODM2IDM4LjE2NCBDMzIuMzg3IDMyLjI3MSAyMC4yNzYgMjEuMjU0IDguMzA1IDEwLjE5NSBDMi42MTIgNC45ODEgLTMuMzU0IDAuMjAxIC05LjQ5OSAtNC40NjUgQy0xMC42MyAtNS4zMjcgLTExLjc1NiAtNi4xOTQgLTEyLjg3NiAtNy4wNyBDLTI3LjU5MyAtMTguNTU2IC00NS4wOTYgLTI4LjI0NCAtNjMuMjU4IC0zMi44MDUgQy02NC40NyAtMzMuMTE5IC02NS42ODEgLTMzLjQzNCAtNjYuOTMgLTMzLjc1OCBDLTkwLjEwMiAtMzkuMTAyIC0xMTcuNjM0IC0zNy44MzcgLTEzOS4zMTkgLTI3LjcwNiBDLTE0MS41MDcgLTI2LjY4OSAtMTQzLjczNyAtMjUuODY3IC0xNDYuMDA4IC0yNS4wNTUgQy0xNjguNzI4IC0xNi4wMjMgLTE4Ny41MjEgMi43OTUgLTE5Ny40NDMgMjQuOTUxIEMtMTk4Ljc2MyAyOC4wMTQgLTIwMC4wMjcgMzEuMDk1IC0yMDEuMjU4IDM0LjE5NSBDLTIwMC45MjggMzQuNTI1IC0yMDAuNTk4IDM0Ljg1NSAtMjAwLjI1OCAzNS4xOTUgQy0xOTkuNzYzIDM1LjAzIC0xOTkuNzYzIDM1LjAzIC0xOTcuMjU4IDM0LjE5NSBDLTE5Ny4zMTggMzQuNzkgLTE5Ny4zNzkgMzUuMzg0IC0xOTcuNDQxIDM1Ljk5NiBDLTE5Ny42MjEgMzcuNzcyIC0xOTcuNzk2IDM5LjU0OCAtMTk3Ljk2OSA0MS4zMjQgQy0xOTguMTQ0IDQzLjA2MyAtMTk4LjMzMyA0NC44MDEgLTE5OC41NDcgNDYuNTM1IEMtMjAxLjAxNSA2OC4yOSAtMTk5LjMzIDg5LjIxIC0xOTAuNDMgMTA5LjMyNCBDLTE4OS4yNTggMTEyLjE5NSAtMTg5LjI1OCAxMTIuMTk1IC0xODkuMjU4IDExNS4xOTUgQy0xODguNTk4IDExNS4xOTUgLTE4Ny45MzggMTE1LjE5NSAtMTg3LjI1OCAxMTUuMTk1IEMtMTg1LjQ0MiAxMTguNjMxIC0xODMuNjMxIDEyMi4wNjkgLTE4MS44MiAxMjUuNTA4IEMtMTgxLjMwNCAxMjYuNDg0IC0xODAuNzg4IDEyNy40NjEgLTE4MC4yNTYgMTI4LjQ2NyBDLTE3OS43NjMgMTI5LjQwNSAtMTc5LjI3IDEzMC4zNDIgLTE3OC43NjIgMTMxLjMwOSBDLTE3OC4zMDYgMTMyLjE3MyAtMTc3Ljg1MSAxMzMuMDM3IC0xNzcuMzgxIDEzMy45MjcgQy0xNzYuMjU4IDEzNi4xOTUgLTE3Ni4yNTggMTM2LjE5NSAtMTc1LjI1OCAxMzkuMTk1IEMtMTc0LjU5OCAxMzkuMTk1IC0xNzMuOTM4IDEzOS4xOTUgLTE3My4yNTggMTM5LjE5NSBDLTE2Ny45MTkgMTQzLjgwMiAtMTY1LjQ5MyAxNDkuNjYyIC0xNjMuMjU4IDE1Ni4xOTUgQy0xNjIuMjY4IDE1Ni4xOTUgLTE2MS4yNzggMTU2LjE5NSAtMTYwLjI1OCAxNTYuMTk1IEMtMTYxLjIwNSAxNDkuNDA5IC0xNjIuMjYyIDE0My40MTggLTE2NS4yNTggMTM3LjE5NSBDLTE2NS45MzIgMTM1LjQ5IC0xNjYuNTk5IDEzMy43ODEgLTE2Ny4yNTggMTMyLjA3IEMtMTY5LjM5NCAxMjYuNzQyIC0xNzEuNTI0IDEyMi44NCAtMTc1LjcxOSAxMTguODYzIEMtMTc5LjMgMTE0Ljk4MiAtMTgyLjIxNyAxMTAuNTA0IC0xODUuMjU4IDEwNi4xOTUgQy0xODQuNTk4IDEwNS44NjUgLTE4My45MzggMTA1LjUzNSAtMTgzLjI1OCAxMDUuMTk1IEMtMTg0LjAyNiAxMDIuNjk0IC0xODQuNzk3IDEwMC4xOTUgLTE4NS41NyA5Ny42OTUgQy0xODUuNzg0IDk2Ljk5OSAtMTg1Ljk5NyA5Ni4zMDMgLTE4Ni4yMTcgOTUuNTg2IEMtMTg2LjQzMyA5NC44OSAtMTg2LjY0OSA5NC4xOTQgLTE4Ni44NzEgOTMuNDc3IEMtMTg3LjA5MyA5Mi43NjIgLTE4Ny4zMTQgOTIuMDQ3IC0xODcuNTQyIDkxLjMxIEMtMTg4LjI1OCA4OS4xOTUgLTE4OC4yNTggODkuMTk1IC0xODkuMDg2IDg3LjI4NSBDLTE5MS42MzkgODEuNDAzIC0xOTEuNjM5IDc1Ljk4MyAtMTkxLjUwOCA2OS42MzMgQy0xOTEuNTAzIDY4LjYzMSAtMTkxLjQ5OCA2Ny42MjggLTE5MS40OTIgNjYuNTk2IEMtMTkxLjM0MyA1Mi40NyAtMTkxLjM0MyA1Mi40NyAtMTg4LjgyIDQ5LjUwOCBDLTE4OC4zMDUgNDkuMDc1IC0xODcuNzg5IDQ4LjY0MiAtMTg3LjI1OCA0OC4xOTUgQy0xODYuMDcgNDYuMDA4IC0xODYuMDcgNDYuMDA4IC0xODUuMjU4IDQ0LjE5NSBDLTE4NC41OTggNDQuMTk1IC0xODMuOTM4IDQ0LjE5NSAtMTgzLjI1OCA0NC4xOTUgQy0xODMuMTM0IDQ1LjE2NSAtMTgzLjAxIDQ2LjEzNCAtMTgyLjg4MyA0Ny4xMzMgQy0xODIuNzggNDcuNjM4IC0xODIuNzggNDcuNjM4IC0xODIuMjU4IDUwLjE5NSBDLTE4MS41OTggNTAuNTI1IC0xODAuOTM4IDUwLjg1NSAtMTgwLjI1OCA1MS4xOTUgQy0xODAuMjA5IDUyLjQ1MSAtMTgwLjE2IDUzLjcwNiAtMTgwLjEwOSA1NSBDLTE3OS4yOTUgNzQuMTI3IC0xNzYuMDQ4IDkwLjQwMiAtMTYxLjIwMyAxMDQuMDkgQy0xNTUuNjc2IDEwOC42MDQgLTE0OS41OTggMTExLjk2IC0xNDMuMjU4IDExNS4xOTUgQy0xNDMuMjU4IDExNS41MjUgLTE0My4yNTggMTE1Ljg1NSAtMTQzLjI1OCAxMTYuMTk1IEMtMTUwLjY0OCAxMTYuOTk5IC0xNTYuMjMzIDExNC4wNTIgLTE2Mi4xOTUgMTA5LjgyIEMtMTY0LjMyIDEwOC4xMDUgLTE2Ni4wMjUgMTA2LjY2IC0xNjcuMjU4IDEwNC4xOTUgQy0xNjguMjQ4IDEwMy44NjUgLTE2OS4yMzggMTAzLjUzNSAtMTcwLjI1OCAxMDMuMTk1IEMtMTczLjc4NiA5OS40MzkgLTE3Ni45MjcgOTUuNDkxIC0xNzcuMjU4IDkwLjE5NSBDLTE3Ny45MTggOTAuMTk1IC0xNzguNTc4IDkwLjE5NSAtMTc5LjI1OCA5MC4xOTUgQy0xODIuMjU4IDgzLjU3IC0xODIuMjU4IDgzLjU3IC0xODIuMjU4IDgwLjE5NSBDLTE4Mi45MTggODAuMTk1IC0xODMuNTc4IDgwLjE5NSAtMTg0LjI1OCA4MC4xOTUgQy0xODIuNjA2IDk1LjgzMiAtMTgwLjA2NCAxMDkuMDk1IC0xNjguNTQzIDEyMC43NDIgQy0xNjcuMjU4IDEyMi4xOTUgLTE2Ny4yNTggMTIyLjE5NSAtMTY3LjI1OCAxMjQuMTk1IEMtMTY2LjU5OCAxMjQuMTk1IC0xNjUuOTM4IDEyNC4xOTUgLTE2NS4yNTggMTI0LjE5NSBDLTE2NC41ODUgMTI1Ljk2NCAtMTYzLjkyIDEyNy43MzUgLTE2My4yNTggMTI5LjUwOCBDLTE2Mi44ODcgMTMwLjQ5NCAtMTYyLjUxNSAxMzEuNDggLTE2Mi4xMzMgMTMyLjQ5NiBDLTE2MS4yNTggMTM1LjE5NSAtMTYxLjI1OCAxMzUuMTk1IC0xNjEuMjU4IDEzOC4xOTUgQy0xNjAuNTk4IDEzOC4xOTUgLTE1OS45MzggMTM4LjE5NSAtMTU5LjI1OCAxMzguMTk1IEMtMTU3LjY5OCAxNDUuMTc3IC0xNTYuNzczIDE1Mi4wNjEgLTE1Ni4yNTggMTU5LjE5NSBDLTE1NS41OTggMTU4Ljg2NSAtMTU0LjkzOCAxNTguNTM1IC0xNTQuMjU4IDE1OC4xOTUgQy0xNTMuMTU2IDE2Mi42MDQgLTE1My4xODEgMTY2LjY3OSAtMTUzLjI1OCAxNzEuMTk1IEMtMTU0LjI0OCAxNzEuMTk1IC0xNTUuMjM4IDE3MS4xOTUgLTE1Ni4yNTggMTcxLjE5NSBDLTE1Ni4wOTMgMTcyLjY4IC0xNTYuMDkzIDE3Mi42OCAtMTU1LjI1OCAxODAuMTk1IEMtMTU4LjUyMiAxNzguMzkxIC0xNjAuMTQ3IDE3Ny4zNjEgLTE2Mi4yNTggMTc0LjE5NSBDLTE2Mi41ODggMTc4LjE1NSAtMTYyLjkxOCAxODIuMTE1IC0xNjMuMjU4IDE4Ni4xOTUgQy0xNjMuOTE4IDE4Ni4xOTUgLTE2NC41NzggMTg2LjE5NSAtMTY1LjI1OCAxODYuMTk1IEMtMTY1LjkxOCAxODQuMjE1IC0xNjYuNTc4IDE4Mi4yMzUgLTE2Ny4yNTggMTgwLjE5NSBDLTE2OS44NjcgMTg2Ljg0MSAtMTcwLjg3MiAxOTMuMDggLTE3MS4yNTggMjAwLjE5NSBDLTE3MC41OTggMjAwLjUyNSAtMTY5LjkzOCAyMDAuODU1IC0xNjkuMjU4IDIwMS4xOTUgQy0xNzEuNTcgMjAzLjI1OCAtMTcxLjU3IDIwMy4yNTggLTE3NC4yNTggMjA1LjE5NSBDLTE3OC4yNTggMjAzLjg2MiAtMTc5LjA5NiAyMDEuNyAtMTgxLjI1OCAxOTguMTk1IEMtMTgxLjU4OCAxOTguNTI1IC0xODEuNTg4IDE5OC41MjUgLTE4My4yNTggMjAwLjE5NSBDLTE4NC4yNDggMjAwLjE5NSAtMTg1LjIzOCAyMDAuMTk1IC0xODYuMjU4IDIwMC4xOTUgQy0xODguMTg4IDE5NC45NDUgLTE4NS45MzMgMTkwLjk4MSAtMTgzLjg4MyAxODYuMTMzIEMtMTgzLjIyNyAxODQuNTM5IC0xODIuNTczIDE4Mi45NDQgLTE4MS45MjIgMTgxLjM0OCBDLTE4MS43NzUgMTgwLjk5NyAtMTgxLjc3NSAxODAuOTk3IC0xODEuMDMgMTc5LjIyMiBDLTE3Ni42NjkgMTY3Ljc3MiAtMTc4LjY3MSAxNTQuMDMxIC0xODMuMzggMTQzLjA3NyBDLTE4Ni4yNjIgMTM2Ljg5OCAtMTg5LjgwMyAxMzEuMDY0IC0xOTMuMjU4IDEyNS4xOTUgQy0yMDguMTk5IDk5Ljc2OCAtMjEzLjI3OCA3MC4yMDkgLTIwNi4wNDEgNDEuMzM0IEMtMTk4LjQ1NCAxMy4zODIgLTE4MC41ODkgLTkuMDU0IC0xNTUuNTcgLTIzLjU1NSBDLTEwMS4zMTcgLTUzLjY1IC00NC44MjggLTM3LjI0OSAwIDAgWiAiIGZpbGw9IiNFMzhEOTkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIyNy4yNTc4MTI1LDc4LjgwNDY4NzUpIi8+DQo8cGF0aCBkPSJNMCAwIEM4LjI0MSA2LjExMSAxMS40NTkgMTIuOTg0IDEzIDIzIEMxMy4zNDcgMjcuNzI2IDEzLjQ2MiAzMi40NSAxMy41NjIgMzcuMTg4IEMxMy44MDEgNDYuODI0IDE0LjIzMSA1Ni4zOTEgMTUgNjYgQzE0LjY3IDY1LjM0IDE0LjM0IDY0LjY4IDE0IDY0IEMtMTYuMDQ0IDY2LjQ3NCAtNDQuMDUyIDgzLjM4IC03MC40NTcgOTYuNzQ2IEMtNzcuNzEzIDEwMC40MDQgLTg1LjA1IDEwMy44NjUgLTkyLjQzOCAxMDcuMjUgQy05My40ODIgMTA3LjcyOSAtOTQuNTI2IDEwOC4yMDcgLTk1LjYwMiAxMDguNyBDLTEwMi44NjMgMTEyIC0xMDIuODYzIDExMiAtMTA0IDExMiBDLTEwNC4xMSAxMTEuMjk5IC0xMDQuMjE5IDExMC41OTcgLTEwNC4zMzIgMTA5Ljg3NSBDLTEwNS4zMjkgMTAzLjkwOSAtMTA2LjY4MSA5OC41ODcgLTEwOSA5MyBDLTEwOC4xMTIgOTIuNzU1IC0xMDcuMjI0IDkyLjUxIC0xMDYuMzA5IDkyLjI1OCBDLTgzLjg4NCA4NS43OTkgLTYxLjk5OSA3NS41NzggLTQzIDYyIEMtNDIuNDc2IDYxLjYyNiAtNDIuNDc2IDYxLjYyNiAtMzkuODI0IDU5LjczIEMtMjEuOTIxIDQ2LjYxNCAtNC4yOTQgMjguNTUzIC0wLjY4OCA1LjgxMiBDLTAuNDQyIDMuODc3IC0wLjIwNyAxLjk0IDAgMCBaIE0tMiAxOCBDLTEgMjAgLTEgMjAgLTEgMjAgWiBNLTMgMjAgQy0yIDIyIC0yIDIyIC0yIDIyIFogTS00IDIyIEMtMyAyNCAtMyAyNCAtMyAyNCBaIE0yIDIzIEMzIDI1IDMgMjUgMyAyNSBaIE0tNSAyNCBDLTUgMjcgLTUgMjcgLTUgMjcgWiBNMSAyNSBDMiAyNyAyIDI3IDIgMjcgWiBNLTcgMjcgQy02IDI5IC02IDI5IC02IDI5IFogTS0xIDI4IEMwIDMwIDAgMzAgMCAzMCBaIE0tOSAzMCBDLTggMzIgLTggMzIgLTggMzIgWiBNLTExIDMzIEMtMTAgMzUgLTEwIDM1IC0xMCAzNSBaIE0tMTMgMzYgQy0xMy42NiAzNy4zMiAtMTQuMzIgMzguNjQgLTE1IDQwIEMtMTQuMDEgMzkuMzQgLTEzLjAyIDM4LjY4IC0xMiAzOCBDLTEyLjMzIDM3LjM0IC0xMi42NiAzNi42OCAtMTMgMzYgWiBNLTIgMzggQy0xMC40NyA0NC44NDUgLTE4Ljc1NSA1MS44ODcgLTI3IDU5IEMtMjIuODM0IDU5IC0yMC43MzcgNTYuNzQ1IC0xNy42MjUgNTQuMjUgQy0xNy4wNiA1My44MDcgLTE2LjQ5NiA1My4zNjMgLTE1LjkxNCA1Mi45MDYgQy0xNC44IDUyLjAyOSAtMTMuNjg5IDUxLjE0NyAtMTIuNTgzIDUwLjI2IEMtMTEuMTAzIDQ5LjA4MiAtOS41OTUgNDcuOTM4IC04LjA4NiA0Ni43OTcgQy03Ljc0MiA0Ni41IC03Ljc0MiA0Ni41IC02IDQ1IEMtNiA0NC4zNCAtNiA0My42OCAtNiA0MyBDLTQuNjggNDIuMzQgLTMuMzYgNDEuNjggLTIgNDEgQy0yIDQwLjAxIC0yIDM5LjAyIC0yIDM4IFogTS0xNyA0MSBDLTE3Ljk5IDQxLjk5IC0xOC45OCA0Mi45OCAtMjAgNDQgQy0xOS42NyA0NC42NiAtMTkuMzQgNDUuMzIgLTE5IDQ2IEMtMTguMDEgNDUuMDEgLTE3LjAyIDQ0LjAyIC0xNiA0MyBDLTE2LjMzIDQyLjM0IC0xNi42NiA0MS42OCAtMTcgNDEgWiBNLTcuNzUgNTQgQy04LjM1MiA1NC40NzcgLTguOTU0IDU0Ljk1NCAtOS41NzQgNTUuNDQ1IEMtMTEuMDU2IDU2LjYyMiAtMTIuNTI5IDU3LjgxIC0xNCA1OSBDLTEzLjY3IDU5LjE2NSAtMTMuNjcgNTkuMTY1IC0xMiA2MCBDLTkuNzQyIDU4LjgyNCAtNy42NDQgNTcuNjA4IC01LjUgNTYuMjUgQy00LjkwNiA1NS44ODkgLTQuMzExIDU1LjUyOCAtMy42OTkgNTUuMTU2IEMtMC43MTggNTMuMjk5IDEuMDI0IDUxLjk2NCAzIDQ5IEMtMS45ODYgNDkgLTQuMDY2IDUxLjAwNCAtNy43NSA1NCBaIE0tMjkgNTMgQy0zMC42MjUgNTUgLTMwLjYyNSA1NSAtMzIgNTcgQy0yOC4xMjUgNTUuMjUgLTI4LjEyNSA1NS4yNSAtMjcgNTMgQy0yNy42NiA1MyAtMjguMzIgNTMgLTI5IDUzIFogTS0xOC42MjUgNTYuNzUgQy0yOS43MTIgNjYuMDc1IC00MS44OTQgNzQuMDY5IC01NCA4MiBDLTUzLjM0IDgyLjMzIC01Mi42OCA4Mi42NiAtNTIgODMgQy00MS41MDEgNzcuNzg1IC0zMi4wNjIgNzAuMTIgLTIyLjY3MyA2My4xOCBDLTIxIDYyIC0yMSA2MiAtMTkgNjEgQy0xOSA2MC4zNCAtMTkgNTkuNjggLTE5IDU5IEMtMTguMjM3IDU4Ljc1MiAtMTcuNDc0IDU4LjUwNSAtMTYuNjg4IDU4LjI1IEMtMTMuNzY0IDU2Ljg5IC0xMi43IDU1LjY4NCAtMTEgNTMgQy0xNC45MTggNTMgLTE1LjcwMSA1NC4xOTcgLTE4LjYyNSA1Ni43NSBaIE0tMzUgNTggQy0zNS4zNTIgNTguMjc4IC0zNS4zNTIgNTguMjc4IC0zNy4xMzMgNTkuNjg4IEMtNTAuNjYyIDcwLjE0MyAtNjUuNzAzIDc3LjUwMiAtODEgODUgQy03Ny40MTcgODYuMTk0IC03Ni45MDEgODUuNzg3IC03My42MDUgODQuMjI3IEMtNzIuNzM5IDgzLjgxOCAtNzEuODcyIDgzLjQxIC03MC45OCA4Mi45OSBDLTcwLjUxOSA4Mi43NjUgLTcwLjUxOSA4Mi43NjUgLTY4LjE4OCA4MS42MjUgQy02Ny4yNDQgODEuMTY4IC02Ni4zIDgwLjcxMSAtNjUuMzI3IDgwLjI0MSBDLTUzLjU2IDc0LjQ0MSAtNDMuMDM2IDY3LjQ4NiAtMzMgNTkgQy0zMy42NiA1OC42NyAtMzQuMzIgNTguMzQgLTM1IDU4IFogTS00LjgxMiA2MS41IEMtNS4zOTMgNjEuNzMyIC01LjM5MyA2MS43MzIgLTguMzMyIDYyLjkwNiBDLTkuMjEyIDYzLjI2NyAtMTAuMDkzIDYzLjYyOCAtMTEgNjQgQy0xMC42NyA2NC42NiAtMTAuMzQgNjUuMzIgLTEwIDY2IEMtOS40MiA2NS44MDcgLTguODQgNjUuNjEzIC04LjI0MiA2NS40MTQgQy03LjQ2MSA2NS4xNTQgLTYuNjggNjQuODkzIC01Ljg3NSA2NC42MjUgQy01LjQ2NiA2NC40ODggLTUuNDY2IDY0LjQ4OCAtMy4zOTUgNjMuNzkzIEMtMS40NTggNjMuMTUyIDAuNDg4IDYyLjU0IDIuNDM4IDYxLjkzOCBDNSA2MSA1IDYxIDcgNTkgQzIuNTI3IDU4LjY2MyAtMC42ODUgNTkuODMyIC00LjgxMiA2MS41IFogTS0zMSA2MiBDLTMxLjMzIDYyLjY2IC0zMS42NiA2My4zMiAtMzIgNjQgQy0zMS4wMSA2My42NyAtMzAuMDIgNjMuMzQgLTI5IDYzIEMtMjkuNjYgNjIuNjcgLTMwLjMyIDYyLjM0IC0zMSA2MiBaIE0tMzUgNjUgQy0zNS4zMyA2NS42NiAtMzUuNjYgNjYuMzIgLTM2IDY3IEMtMzUuMDEgNjYuNjcgLTM0LjAyIDY2LjM0IC0zMyA2NiBDLTMzLjY2IDY1LjY3IC0zNC4zMiA2NS4zNCAtMzUgNjUgWiBNLTUzIDc3IEMtNTMuMzMgNzcuNjYgLTUzLjY2IDc4LjMyIC01NCA3OSBDLTUzLjAxIDc4LjY3IC01Mi4wMiA3OC4zNCAtNTEgNzggQy01MS42NiA3Ny42NyAtNTIuMzIgNzcuMzQgLTUzIDc3IFogTS01OS43MTUgODAuNzQ0IEMtNjAuNDc2IDgxLjEyNSAtNjEuMjM3IDgxLjUwNSAtNjIuMDIgODEuODk3IEMtNjIuODQxIDgyLjMxMiAtNjMuNjYyIDgyLjcyOCAtNjQuNTA4IDgzLjE1NiBDLTY1LjM0OCA4My41NzggLTY2LjE4OSA4NCAtNjcuMDU1IDg0LjQzNCBDLTY5Ljc0NyA4NS43ODYgLTcyLjQzNiA4Ny4xNDMgLTc1LjEyNSA4OC41IEMtNzYuOTQ2IDg5LjQxNiAtNzguNzY4IDkwLjMzMSAtODAuNTkgOTEuMjQ2IEMtODUuMDYyIDkzLjQ5MyAtODkuNTMyIDk1Ljc0NSAtOTQgOTggQy05MC42MTQgOTkuMTI5IC05MC4xNzUgOTguOTQxIC04Ny4wNDMgOTcuNjI5IEMtODYuMjY2IDk3LjMwNiAtODUuNDkgOTYuOTgyIC04NC42OSA5Ni42NDkgQy04My44NjQgOTYuMjkxIC04My4wMzggOTUuOTMyIC04Mi4xODggOTUuNTYyIEMtODEuMzQyIDk1LjIgLTgwLjQ5NiA5NC44MzcgLTc5LjYyNSA5NC40NjQgQy02MC41MiA4Ni4xMDEgLTYwLjUyIDg2LjEwMSAtNTQgNzkgQy01Ni40MDcgNzkgLTU3LjU2OSA3OS42NjQgLTU5LjcxNSA4MC43NDQgWiBNLTYwIDg1IEMtNjAuMzMgODUuNjYgLTYwLjY2IDg2LjMyIC02MSA4NyBDLTYwLjAxIDg2LjY3IC01OS4wMiA4Ni4zNCAtNTggODYgQy01OC42NiA4NS42NyAtNTkuMzIgODUuMzQgLTYwIDg1IFogTS02OCA5MCBDLTY3LjY3IDkwLjE2NSAtNjcuNjcgOTAuMTY1IC02NiA5MSBDLTYzLjM3NSA5MC4wNjIgLTYzLjM3NSA5MC4wNjIgLTYxIDg5IEMtNjEgODguMzQgLTYxIDg3LjY4IC02MSA4NyBDLTYzLjg5NSA4NyAtNjUuNTk3IDg4LjQ4MiAtNjggOTAgWiAiIGZpbGw9IiNFQUNDQ0EiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMzNSwxNDkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjE5NiAwLjk5MyAwLjM5MiAxLjk4NSAwLjU5NCAzLjAwOCBDMy44NTMgMTguMjY5IDEwLjY3MiAyOS4yNyAyMSA0MSBDMjEuNzA5IDQxLjg0MiAyMi40MTggNDIuNjg0IDIzLjE0OCA0My41NTEgQzQ0LjE0NiA2Ny45MjEgNzcuODYzIDg1IDEwOSA5MiBDMTA4Ljc5NSA5Mi41OTQgMTA4LjU5IDkzLjE4OSAxMDguMzc5IDkzLjgwMSBDMTA2LjI5NiAxMDAuMjA4IDEwNS4zNyAxMDYuMjgyIDEwNSAxMTMgQzEwNC42NyAxMTIuMDEgMTA0LjM0IDExMS4wMiAxMDQgMTEwIEMxMDEuOTU2IDEwOS4yNzYgOTkuOTA1IDEwOC41NyA5Ny44MzEgMTA3LjkzOCBDOTIuMDkzIDEwNi4wMzcgODYuNjI5IDEwMy40MjIgODEuMTI1IDEwMC45MzggQzgwLjQ4MiAxMDAuNjQ4IDc5LjgzOCAxMDAuMzU5IDc5LjE3NSAxMDAuMDYxIEM2OS45ODggOTUuOTI1IDYxLjAwMyA5MS41MTggNTIuMTMzIDg2LjczOCBDMzcuNDQ3IDc4Ljg0NCAyMi40NyA3MC44NDYgNi45MzggNjQuNzUgQzYuNjIxIDY0LjYyNSA2LjYyMSA2NC42MjUgNS4wMTcgNjMuOTkgQy0xLjE1IDYxLjY5OSAtNy41ODQgNjAuNCAtMTQgNTkgQy0xMy43NjIgNTMuNjI4IC0xMy41MTMgNDguMjU3IC0xMy4yNTUgNDIuODg3IEMtMTMuMTY5IDQxLjA2NCAtMTMuMDg2IDM5LjI0IC0xMy4wMDUgMzcuNDE3IEMtMTEuODQ0IDExLjI0MyAtMTEuODQ0IDExLjI0MyAtNy4wNjIgNS41IEMtNi41NTggNC44NzEgLTYuMDU0IDQuMjQyIC01LjUzNSAzLjU5NCBDLTIuMDc0IDAgLTIuMDc0IDAgMCAwIFogTTEwIDM0IEMxMS4zMiAzNi4zMSAxMi42NCAzOC42MiAxNCA0MSBDMTQuNjYgNDEgMTUuMzIgNDEgMTYgNDEgQzE2IDQxLjY2IDE2IDQyLjMyIDE2IDQzIEMxNi42NiA0MyAxNy4zMiA0MyAxOCA0MyBDMTguMTEzIDQzLjI3OCAxOC4xMTMgNDMuMjc4IDE4LjY4OCA0NC42ODggQzIwLjk3NiA0OC43MiAyNC4xNzYgNTEuNDUxIDI4IDU0IEMyNi42NzMgNTEuMDc4IDI1LjIwOCA0OC45MzUgMjIuOTk2IDQ2LjYxNyBDMjIuNDIxIDQ2LjAwNyAyMS44NDUgNDUuMzk4IDIxLjI1MiA0NC43NyBDMjAuNjUzIDQ0LjE0NCAyMC4wNTQgNDMuNTE5IDE5LjQzOCA0Mi44NzUgQzE4LjI0NyA0MS42MjQgMTcuMDU4IDQwLjM3MiAxNS44NzEgMzkuMTE3IEMxNS42MDggMzguODQyIDE1LjYwOCAzOC44NDIgMTQuMjc1IDM3LjQ0OSBDMTMgMzYgMTMgMzYgMTIgMzQgQzExLjM0IDM0IDEwLjY4IDM0IDEwIDM0IFogTTQgMzcgQzUuNTYgNDAuNjA3IDcuNzU4IDQzLjIxMiAxMC4zNzUgNDYuMTI1IEMxMS4xNDYgNDYuOTk0IDExLjkxNyA0Ny44NjMgMTIuNzExIDQ4Ljc1OCBDMTQuNzc5IDUwLjc4MyAxNi4zNDcgNTEuOTIyIDE5IDUzIEMxOC42NyA1Mi4wMSAxOC4zNCA1MS4wMiAxOCA1MCBDMTcuMzQgNTAgMTYuNjggNTAgMTYgNTAgQzE1Ljc2NCA0OS40MzggMTUuNTI4IDQ4Ljg3NiAxNS4yODUgNDguMjk3IEMxMy43MDIgNDUuNDY3IDExLjc0OCA0My41MiA5LjQzOCA0MS4yNSBDOC42MzIgNDAuNDUxIDcuODI2IDM5LjY1MiA2Ljk5NiAzOC44MjggQzUgMzcgNSAzNyA0IDM3IFogTTIgNTIgQzIuNjYgNTIuMzMgMi42NiA1Mi4zMyA2IDU0IEM1LjY3IDUzLjM0IDUuMzQgNTIuNjggNSA1MiBDNC4wMSA1MiAzLjAyIDUyIDIgNTIgWiBNNiA1NCBDNi45OSA1NC45OSA3Ljk4IDU1Ljk4IDkgNTcgQzkuNjYgNTYuNjcgMTAuMzIgNTYuMzQgMTEgNTYgQzEwLjE3NSA1NS42NyAxMC4xNzUgNTUuNjcgNiA1NCBaIE0xNCA1NCBDMTQgNTQuNjYgMTQgNTUuMzIgMTQgNTYgQzE1Ljk2MSA1Ny4zODkgMTcuOTYyIDU4LjcyNiAyMCA2MCBDMjAuNjYgNTkuNjcgMjEuMzIgNTkuMzQgMjIgNTkgQzIxLjA1MSA1OC4xNzUgMjAuMTAyIDU3LjM1IDE5LjEyNSA1Ni41IEMxOC41OTEgNTYuMDM2IDE4LjA1OCA1NS41NzIgMTcuNTA4IDU1LjA5NCBDMTYgNTQgMTYgNTQgMTQgNTQgWiBNMjggNTQgQzI5LjMyOSA1Ny4wNzMgMzAuNTg1IDU4Ljc0IDMzLjMxNiA2MC42NjQgQzMzLjY1MyA2MC45MDMgMzMuNjUzIDYwLjkwMyAzNS4zNTUgNjIuMTExIEMzNi4wODQgNjIuNjEgMzYuODEyIDYzLjExIDM3LjU2MiA2My42MjUgQzM4LjMyIDY0LjE1IDM5LjA3OCA2NC42NzUgMzkuODU5IDY1LjIxNiBDNTIuOTc2IDc0LjE4NyA2Ni4xNDkgODEuMzQyIDgxIDg3IEM4MS45MjMgODcuNDEyIDgyLjg0NiA4Ny44MjUgODMuNzk3IDg4LjI1IEM4NiA4OSA4NiA4OSA4OSA4OCBDODguMzE5IDg3LjczMiA4Ny42MzkgODcuNDY0IDg2LjkzOCA4Ny4xODggQzY4LjI1NCA3OS42MzUgNDkuODQ5IDcwLjMxNSAzNC4yODkgNTcuNDAzIEMzMC4xNzkgNTQgMzAuMTc5IDU0IDI4IDU0IFogTTIyIDYwIEMyMy41NDcgNjQuNTQ2IDI3LjEgNjYuNTcgMzAuODc1IDY5LjE4OCBDMzEuNSA2OS42MzggMzIuMTI1IDcwLjA4OSAzMi43NyA3MC41NTMgQzM1Ljg1NiA3Mi43MjkgMzguMjU1IDc0LjIzNCA0MiA3NSBDMzguODc0IDcxLjYwNiAzNi40MzUgNjkuMzk0IDMyIDY4IEMzMiA2Ny4zNCAzMiA2Ni42OCAzMiA2NiBDMzAuMDY2IDY0LjQ5MiAzMC4wNjYgNjQuNDkyIDI3LjU2MiA2Mi44NzUgQzI2LjczOSA2Mi4zMzYgMjUuOTE1IDYxLjc5NyAyNS4wNjYgNjEuMjQyIEMyMyA2MCAyMyA2MCAyMiA2MCBaIE00MiA3NSBDNDIuMzMgNzUuNjYgNDIuNjYgNzYuMzIgNDMgNzcgQzQzLjY2IDc2LjY3IDQ0LjMyIDc2LjM0IDQ1IDc2IEM0NC4wMSA3NS42NyA0My4wMiA3NS4zNCA0MiA3NSBaIE00NSA3NyBDNDUuOTkgNzcuOTkgNDYuOTggNzguOTggNDggODAgQzQ4LjY2IDc5LjY3IDQ5LjMyIDc5LjM0IDUwIDc5IEM0OS4xNzUgNzguNjcgNDkuMTc1IDc4LjY3IDQ1IDc3IFogTTU0IDc4IEM1Ny4xNDQgODEuMzI5IDYwLjY5NiA4My4zOTEgNjQuNjI1IDg1LjY4OCBDNjUuMzcyIDg2LjEyNSA2Ni4xMTkgODYuNTYzIDY2Ljg4OCA4Ny4wMTQgQzc3LjA3MSA5Mi44ODMgODcuODE0IDk4LjMxOSA5OSAxMDIgQzk5Ljk5IDEwMS42NyAxMDAuOTggMTAxLjM0IDEwMiAxMDEgQzk0LjQxIDk3LjcgODYuODIgOTQuNCA3OSA5MSBDNzkuMzMgOTAuMzQgNzkuNjYgODkuNjggODAgODkgQzc5LjM5NyA4OC44MDcgNzguNzkzIDg4LjYxMyA3OC4xNzIgODguNDE0IEM3Ny4zNzMgODguMTU0IDc2LjU3MyA4Ny44OTMgNzUuNzUgODcuNjI1IEM3NC45NjEgODcuMzcgNzQuMTcyIDg3LjExNSA3My4zNTkgODYuODUyIEM2OC4wOTUgODQuOTUxIDYzLjMzIDgxLjk3IDU4LjQ2MSA3OS4yNDIgQzU2IDc4IDU2IDc4IDU0IDc4IFogTTUwIDgwIEM1NS45NzUgODYuMzEzIDYzLjc5IDg5Ljk4OSA3MS40MzggOTMuOTM4IEM3Mi4wNDEgOTQuMjU2IDcyLjY0NCA5NC41NzUgNzMuMjY1IDk0LjkwNCBDNzQuODA2IDk1LjY4MSA3Ni40MDEgOTYuMzQ5IDc4IDk3IEM3OC45OSA5Ni42NyA3OS45OCA5Ni4zNCA4MSA5NiBDNzMuNjM3IDkxLjczNCA2Ni4yNDIgODcuNTM1IDU4Ljc1IDgzLjUgQzU4LjEwNyA4My4xNSA1Ny40NjMgODIuOCA1Ni44MDEgODIuNDM5IEM1Mi4yMzYgODAgNTIuMjM2IDgwIDUwIDgwIFogIiBmaWxsPSIjRUVEMkQzIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2NDAsMTUyKSIvPg0KPHBhdGggZD0iTTAgMCBDMS4xMDMgLTAuMDEyIDIuMjA3IC0wLjAyNCAzLjM0NCAtMC4wMzcgQzE0LjE1OSAtMC4wNTYgMjQuMTk0IDEuNTk1IDM0LjUgNC44MTIgQzM0Ljg3OCA0LjkyNyAzNC44NzggNC45MjcgMzYuNzkzIDUuNTA4IEMzOC42MTQgNi4wNjEgNDAuNDMyIDYuNjIzIDQyLjI1IDcuMTg4IEM0Mi4yNSA3Ljg0NyA0Mi4yNSA4LjUwOCA0Mi4yNSA5LjE4OCBDNDIuNzc3IDkuMjkzIDQzLjMwNCA5LjM5OSA0My44NDggOS41MDggQzU1LjUyNSAxMi44MTIgNjQuNTIzIDIwLjEzIDczLjI1IDI4LjE4OCBDNzMuNjMxIDI4LjUxNiA3My42MzEgMjguNTE2IDc1LjU1OSAzMC4xOCBDODEuNzQyIDM1Ljc5NyA4NS41MjQgNDIuODI1IDg5LjI1IDUwLjE4OCBDODkuNzQ4IDUxLjE2OCA5MC4yNDUgNTIuMTQ5IDkwLjc1OCA1My4xNiBDOTkuMTk1IDcxLjUyNCAxMDAuMzk4IDk2LjAzOCA5NC4yNSAxMTUuMTg4IEM5My45MzcgMTE2LjI1NSA5My42MjQgMTE3LjMyMiA5My4zMDEgMTE4LjQyMiBDOTEuNjE4IDEyMy44NzcgOTAuMDA4IDEyOC44MjQgODYuMjUgMTMzLjE4OCBDODUuMjYgMTMzLjE4OCA4NC4yNyAxMzMuMTg4IDgzLjI1IDEzMy4xODggQzgzLjc3NCAxMjkuOTM5IDg0LjY1NCAxMjYuOTY2IDg1Ljc1IDEyMy44NzUgQzg4Ljc5NSAxMTQuNzk4IDg4LjM2MSAxMDUuNjQgODguMjUgOTYuMTg4IEM4Ny4yNiA5Ni4xODggODYuMjcgOTYuMTg4IDg1LjI1IDk2LjE4OCBDODUuMTE1IDk2Ljc5NiA4NC45NzkgOTcuNDA0IDg0Ljg0IDk4LjAzMSBDODAuNzA3IDExNC44NiA3My43NTcgMTI4Ljk0MiA1OS4yNSAxMzkuMTg4IEM1Ni41MjkgMTM5LjkyOCA1NC4wODkgMTM5Ljk5NSA1MS4yNSAxNDAuMTg4IEM1MS4yNSAxMzkuNTI4IDUxLjI1IDEzOC44NjggNTEuMjUgMTM4LjE4OCBDNTEuODE3IDEzNy45MyA1MS44MTcgMTM3LjkzIDU0LjY4OCAxMzYuNjI1IEM2Ni4yMjQgMTMwLjgwNiA3My44NTggMTIyLjI5OSA3OC4yNSAxMTAuMTg4IEM3OS4wODEgMTA2Ljc1MiA3OS41NzYgMTAzLjMxOSA4MCA5OS44MTIgQzgwLjA2IDk5LjMzNSA4MC4wNiA5OS4zMzUgODAuMzYxIDk2LjkxNyBDODIuNzc3IDc2LjA3NSA4MS43ODIgNTYuNzcyIDY4LjE4NCAzOS41NzQgQzY1Ljk1MyAzNy4wMTggNjMuNjQzIDM0LjU5MiA2MS4yNSAzMi4xODggQzYwLjkxNyAzMS44MzggNjAuOTE3IDMxLjgzOCA1OS4yMzQgMzAuMDY2IEM0Mi45MjggMTQuMTAyIDE2LjQxNiA3LjkyOSAtNS42MzQgNy45MzkgQy0xMy4zMzIgOC4wMzEgLTIwLjMyOSA5LjEwMSAtMjcuNzUgMTEuMTg4IEMtMjkuMTA2IDExLjUzMiAtMzAuNDYzIDExLjg3NiAtMzEuODIgMTIuMjE5IEMtNDIuMTc3IDE0LjkzOCAtNTEuNDE0IDE4Ljk3NyAtNjAuNzUgMjQuMTg4IEMtNjEuODgzIDI0LjgxNyAtNjMuMDE2IDI1LjQ0NiAtNjQuMTg0IDI2LjA5NCBDLTcxLjIyNiAzMC4yMiAtNzcuMzEzIDM0Ljk4NiAtODMuNDM0IDQwLjMyOCBDLTg4LjQ1NyA0NC43MDIgLTkzLjczNiA0OC43NTIgLTk5IDUyLjgyOSBDLTEwMC43NjUgNTQuMTk5IC0xMDIuNTIyIDU1LjU3OSAtMTA0LjI3NyA1Ni45NjEgQy0xMDUuNDE0IDU3Ljg0OSAtMTA2LjU1MSA1OC43MzcgLTEwNy42ODggNTkuNjI1IEMtMTA4LjY4NyA2MC40MDcgLTEwOS42ODYgNjEuMTkgLTExMC43MTUgNjEuOTk2IEMtMTEzLjk2MSA2NC4zNCAtMTE3LjI0NCA2Ni4yNjEgLTEyMC43NSA2OC4xODggQy0xMjAuNzUgNjcuMTk4IC0xMjAuNzUgNjYuMjA3IC0xMjAuNzUgNjUuMTg4IEMtMTE4LjgzNiA2My41NjYgLTExOC44MzYgNjMuNTY2IC0xMTYuMTI1IDYxLjc1IEMtMTExLjQzNyA1OC40NzIgLTEwNy4wNjYgNTUuMDAzIC0xMDIuNzUgNTEuMjUgQy0xMDIuMTUxIDUwLjczMiAtMTAxLjU1MyA1MC4yMTQgLTEwMC45MzYgNDkuNjggQy05OS43NTMgNDguNjU1IC05OC41NzEgNDcuNjMxIC05Ny4zODkgNDYuNjA1IEMtODUuMTY1IDM2LjAyOCAtNzIuMjI1IDI2LjAyMyAtNTguMTI1IDE4LjA2MiBDLTU3LjQ5OSAxNy43MDkgLTU2Ljg3MyAxNy4zNTUgLTU2LjIyOCAxNi45OSBDLTUxLjg2NSAxNC42MSAtNDcuNDEzIDEyLjg5NyAtNDIuNzUgMTEuMTg4IEMtNDIuNDIgMTAuODU4IC00Mi4wOSAxMC41MjggLTQxLjc1IDEwLjE4OCBDLTQyLjA4IDkuODU4IC00Mi4wOCA5Ljg1OCAtNDMuNzUgOC4xODggQy0yOS4xNSAyLjUyNiAtMTUuNjEgMC4wMDkgMCAwIFogIiBmaWxsPSIjRDY4MDhCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDYuNzUsNTIuODEyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuNjUgMC42NiAzLjMgMS4zMiA1IDIgQzUuMzMgMS4zNCA1LjY2IDAuNjggNiAwIEM5LjM3MSA3LjA0OSAxMS4xODIgMTQuMTUgMTEgMjIgQzEwLjM0IDIyLjMzIDkuNjggMjIuNjYgOSAyMyBDOC4wNSAyNC44NjYgNy4xMDUgMjYuNzM1IDYuMTg4IDI4LjYxNyBDMi4zODIgMzYuMjU0IC0xLjU4NCA0My4zNiAtOSA0OCBDLTExLjQ4OSA0OC43ODEgLTEzLjM2MiA0OC45NDUgLTE2IDQ5IEMtMTQuNjggNDcuMzUgLTEzLjM2IDQ1LjcgLTEyIDQ0IEMtMTIuNjYgNDMuNjcgLTEzLjMyIDQzLjM0IC0xNCA0MyBDLTExLjM2IDQxLjAyIC04LjcyIDM5LjA0IC02IDM3IEMtNi42NiAzNi42NyAtNy4zMiAzNi4zNCAtOCAzNiBDLTguMzMgMzUuMDEgLTguNjYgMzQuMDIgLTkgMzMgQy0xMC42NSAzNC45OCAtMTIuMyAzNi45NiAtMTQgMzkgQy0xNC42NiAzOC4zNCAtMTUuMzIgMzcuNjggLTE2IDM3IEMtMTYuMDk3IDM3LjI3NyAtMTYuMDk3IDM3LjI3NyAtMTYuNTg2IDM4LjY4IEMtMTYuODQ2IDM5LjQwNCAtMTcuMTA3IDQwLjEyOSAtMTcuMzc1IDQwLjg3NSBDLTE3LjYzIDQxLjU5NCAtMTcuODg1IDQyLjMxNCAtMTguMTQ4IDQzLjA1NSBDLTE5IDQ1IC0xOSA0NSAtMjEgNDcgQy0yMC45NDIgNDcuNzg5IC0yMC44ODQgNDguNTc4IC0yMC44MjQgNDkuMzkxIEMtMjEgNTIgLTIxIDUyIC0yMy4wODIgNTMuOTg0IEMtMjMuOTgzIDU0LjU2NyAtMjQuODg0IDU1LjE1IC0yNS44MTIgNTUuNzUgQy0yNi43MDYgNTYuMzQzIC0yNy41OTkgNTYuOTM2IC0yOC41MiA1Ny41NDcgQy0zMy4zODcgNjAuMzk4IC0zNy45NjggNjAuMjc1IC00My40OCA2MC41MjMgQy00Ni40MTEgNjAuOTIgLTQ4LjE4OCA2MS40MTEgLTUwLjgzMiA2Mi41MjcgQy01NS40MjEgNjQuMzY4IC01OS42MTIgNjQuMzQzIC02NC41IDY0LjE4OCBDLTY1LjMyMiA2NC4xNzQgLTY2LjE0NSA2NC4xNiAtNjYuOTkyIDY0LjE0NiBDLTY4Ljk5NSA2NC4xMTIgLTcwLjk5OCA2NC4wNTggLTczIDY0IEMtNzMgNjMuMzQgLTczIDYyLjY4IC03MyA2MiBDLTczLjUxNiA2MS42MDggLTc0LjAzMSA2MS4yMTYgLTc0LjU2MiA2MC44MTIgQy03NS4wMzcgNjAuMjE0IC03NS41MTEgNTkuNjE2IC03NiA1OSBDLTc1Ljc3MyA1Ny44ODYgLTc1LjU0NiA1Ni43NzIgLTc1LjMxMiA1NS42MjUgQy03NSA1MiAtNzUgNTIgLTc2LjIyMyA1MC41MDQgQy03Ny43NjcgNDkuMjczIC03OS4zODIgNDguMTMzIC04MSA0NyBDLTgxLjMzIDQ2LjM0IC04MS42NiA0NS42OCAtODIgNDUgQy04My4zMiA0NSAtODQuNjQgNDUgLTg2IDQ1IEMtODQuNjggNDUuNjYgLTgzLjM2IDQ2LjMyIC04MiA0NyBDLTgyIDQ3LjY2IC04MiA0OC4zMiAtODIgNDkgQy04OC45MjUgNDguMDgzIC05Mi45MjkgNDYuODI0IC05OCA0MiBDLTk4Ljk5IDQxLjY3IC05OS45OCA0MS4zNCAtMTAxIDQxIEMtMTAxLjMzIDQxLjk5IC0xMDEuNjYgNDIuOTggLTEwMiA0NCBDLTEwMiA0MCAtMTAyIDQwIC0xMDEgMzcgQy0xMDEuNjE5IDM2LjUyNiAtMTAyLjIzNyAzNi4wNTEgLTEwMi44NzUgMzUuNTYyIEMtMTA1LjcyOSAzMi4xMjEgLTEwNi43ODYgMjguNDY3IC0xMDcgMjQgQy0xMDYuNjcgMjMuNTA1IC0xMDYuNjcgMjMuNTA1IC0xMDUgMjEgQy0xMDUgMjIuMzIgLTEwNSAyMy42NCAtMTA1IDI1IEMtMTAzLjAyIDI0LjY3IC0xMDEuMDQgMjQuMzQgLTk5IDI0IEMtOTkgMjQuNjYgLTk5IDI1LjMyIC05OSAyNiBDLTEwMC4zMiAyNiAtMTAxLjY0IDI2IC0xMDMgMjYgQy0xMDAuOTgzIDMwLjg1MiAtOTcuNTUxIDMyLjY4NSAtOTMgMzUgQy05MCAzNS44MTIgLTkwIDM1LjgxMiAtODggMzYgQy04OCAzNi42NiAtODggMzcuMzIgLTg4IDM4IEMtODcuNTY3IDM3LjgzNSAtODcuNTY3IDM3LjgzNSAtODUuMzc1IDM3IEMtODEuODYyIDM1Ljk1OSAtNzkuNjE3IDM1LjM4NCAtNzYgMzYgQy03NC4wNTYgMzcuODQyIC03Mi42MTcgMzkuODQ0IC03MSA0MiBDLTcwLjM0IDQyIC02OS42OCA0MiAtNjkgNDIgQy02OSA0Mi42NiAtNjkgNDMuMzIgLTY5IDQ0IEMtNjcuNzIxIDQzLjgxNCAtNjYuNDQyIDQzLjYyOSAtNjUuMTI1IDQzLjQzOCBDLTYxLjI1IDQyLjg3NSAtNjEuMjUgNDIuODc1IC01OSA0NCBDLTUzLjkxMyA0Mi44MjIgLTUwLjU1MyA0MC44MDcgLTQ3IDM3IEMtNDQuNzUgMzYuMjUgLTQ0Ljc1IDM2LjI1IC00MyAzNiBDLTQyLjY3IDM2LjY2IC00Mi4zNCAzNy4zMiAtNDIgMzggQy00MS4wMSAzNy42NyAtNDAuMDIgMzcuMzQgLTM5IDM3IEMtMzkgMzguMzIgLTM5IDM5LjY0IC0zOSA0MSBDLTMxLjQ5NiAzOS40MTUgLTI2Ljc1OSAzNy4wOTkgLTIyIDMxIEMtMjEuNDY0IDMwLjA3MiAtMjAuOTI4IDI5LjE0NCAtMjAuMzc1IDI4LjE4OCBDLTE4LjYzMyAyNS40MTYgLTE3LjAzIDI1LjAzNyAtMTQgMjQgQy0xMy42NyAyMy4zNCAtMTMuMzQgMjIuNjggLTEzIDIyIEMtMTMgMjIuNjYgLTEzIDIzLjMyIC0xMyAyNCBDLTcuNzg3IDIxLjc4NCAtNC42MjYgMjAuMjUyIC0yIDE1IEMtMS4zNCAxNSAtMC42OCAxNSAwIDE1IEMwIDEwLjA1IDAgNS4xIDAgMCBaICIgZmlsbD0iI0REQTlBOSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjIwLDI0NCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC42NiAwIDEuMzIgMCAyIEMwLjg0MyAxLjk3NyAxLjY4NiAxLjk1NCAyLjU1NSAxLjkzIEMzLjEwMyAxLjkyMSAzLjEwMyAxLjkyMSA1Ljg3NSAxLjg3NSBDNi40MiAxLjg2MyA2LjQyIDEuODYzIDkuMTggMS44MDUgQzEyIDIgMTIgMiAxNCA0IEMxMi42ODQgNC4wODYgMTEuMzY4IDQuMTczIDEwLjAxMiA0LjI2MiBDMC4xNDUgNS4wMDggLTguMzU3IDUuODA4IC0xNyAxMSBDLTE3Ljg3MyAxMS40NzEgLTE4Ljc0NSAxMS45NDEgLTE5LjY0NSAxMi40MjYgQy0yNS40NjcgMTUuNzgyIC0zMC4yNDIgMTkuODY3IC0zNSAyNC41NjIgQy0zNS4yNzYgMjQuODM0IC0zNS4yNzYgMjQuODM0IC0zNi42NzMgMjYuMjA1IEMtMzkuOTUyIDI5LjU1NSAtNDIuMDIzIDMyLjY5OSAtNDQgMzcgQy00NC4zODIgMzcuNDMzIC00NC4zODIgMzcuNDMzIC00Ni4zMTIgMzkuNjI1IEMtNTAuMjI3IDQ0LjEzNSAtNTIuNDMzIDQ5LjY2IC01NSA1NSBDLTU2LjE2NiA1Ny4yNzEgLTU3LjMzMyA1OS41NDIgLTU4LjUgNjEuODEyIEMtNjYuNzE5IDc4LjIwNyAtNzIuMTEgOTUuNjkxIC03Ny4yNTggMTEzLjI1IEMtNzguOTY4IDExOS4wNjkgLTgwLjgwNyAxMjMuODQ5IC04NCAxMjkgQy04NC40MDIgMTI5Ljk4NiAtODQuODA0IDEzMC45NzIgLTg1LjIxOSAxMzEuOTg4IEMtODcuOTA3IDEzOC4zOTUgLTkxLjY3OCAxNDQuMjk4IC05NS4xNzQgMTUwLjI4NyBDLTk4LjY3MyAxNTYuMzcyIC0xMDEuNjAzIDE2Mi40MDMgLTEwNCAxNjkgQy0xMDQuMTg2IDE2OS40OTEgLTEwNC4xODYgMTY5LjQ5MSAtMTA1LjEyNSAxNzEuOTc3IEMtMTEzLjMyOCAxOTYuODA2IC0xMTMuNDU3IDIyMy4xOTggLTExMSAyNDkgQy0xMTUuNjMgMjQ0LjM3IC0xMTYuNDQxIDIzNS4zMjcgLTExNyAyMjkgQy0xMTYuOTI1IDIyMS4wNzQgLTExNi4wNjcgMjEzLjE5MyAtMTE1LjEzNCAyMDUuMzI4IEMtMTE1IDIwMyAtMTE1IDIwMyAtMTE2IDIwMSBDLTExNy43MzUgMTc1Ljc2NSAtMTA5Ljk0MSAxNTQuNDkxIC05Ni4zOTEgMTMzLjUwOCBDLTg1LjMzNyAxMTUuNjA5IC03OS4zMzIgOTQuODM0IC03My4wMjIgNzQuOTEyIEMtNzEuMDkgNjguOTIzIC02OC45MzIgNjMuMzE2IC02NiA1Ny43NSBDLTY1LjY3IDU3LjEwOCAtNjUuMzQgNTYuNDY2IC02NSA1NS44MDUgQy02NC4zMzggNTQuNTE4IC02My42NzMgNTMuMjMyIC02My4wMDQgNTEuOTQ5IEMtNjEuOTU0IDQ5LjkxIC02MC45NDEgNDcuODU1IC01OS45MyA0NS43OTcgQy01Ny42NjMgNDEuMjUxIC01NC45MTkgMzcuMTUxIC01MiAzMyBDLTUxLjU0OSAzMi4zNTMgLTUxLjA5OCAzMS43MDYgLTUwLjYzMyAzMS4wMzkgQy0zOC43MTMgMTQuNTM5IC0yMS43NjggLTAuNzk0IDAgMCBaICIgZmlsbD0iI0JDNjU2RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjA2LDEyMSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjEyOSAxLjc3IC0wLjEyOSAxLjc3IC0xIDQgQy0zLjU5IDUuODI0IC0zLjU5IDUuODI0IC02LjkzOCA3LjY4OCBDLTEzLjM3MSAxMS40MiAtMTguNjU3IDE1LjgwOSAtMjQgMjEgQy0yNC42MDEgMjEuNTM5IC0yNS4yMDEgMjIuMDc4IC0yNS44MiAyMi42MzMgQy00Ni4yMDkgNDEuNTA0IC01NC44MjYgNjkuODQ3IC02Mi4zNjMgOTUuNjY4IEMtNjUuNTYgMTA2LjQ0MSAtNjkuNjA3IDExNi4xNTIgLTc1IDEyNiBDLTc1LjIyNiAxMjYuNDE0IC03NS4yMjYgMTI2LjQxNCAtNzYuMzY4IDEyOC41MDggQy03OC4yODIgMTMyLjAxMiAtODAuMiAxMzUuNTEzIC04Mi4xNDMgMTM5IEMtODYuMjk2IDE0Ni40NTIgLTkwLjE2NiAxNTMuODEzIC05MyAxNjEuODc1IEMtOTMuMTI3IDE2Mi4yMzYgLTkzLjEyNyAxNjIuMjM2IC05My43NyAxNjQuMDYyIEMtOTkuMTg5IDE3OS45ODEgLTEwMS4yMzIgMTk1Ljc0NCAtMTAxLjI1IDIxMi41IEMtMTAxLjI1MSAyMTMuMjE3IC0xMDEuMjUzIDIxMy45MzMgLTEwMS4yNTQgMjE0LjY3MSBDLTEwMS4yNSAyMjUuMTEzIC0xMDAuNjY0IDIzNC44NTkgLTk4IDI0NSBDLTk1LjM3NSAyNTUuNDY1IC05Mi40NjIgMjY4LjM4NSAtOTYgMjc5IEMtOTYuMDgxIDI4MC42MjcgLTk2LjEwOCAyODIuMjU4IC05Ni4wOTggMjgzLjg4NyBDLTk2LjA5NCAyODQuODI1IC05Ni4wOTEgMjg1Ljc2MiAtOTYuMDg4IDI4Ni43MjkgQy05Ni4wODQgMjg3LjIxNyAtOTYuMDg0IDI4Ny4yMTcgLTk2LjA2MiAyODkuNjg4IEMtOTYuMDU4IDI5MC42NzYgLTk2LjA1MyAyOTEuNjY0IC05Ni4wNDkgMjkyLjY4MiBDLTk2LjAzNyAyOTUuMTIxIC05Ni4wMjEgMjk3LjU2MSAtOTYgMzAwIEMtOTUuMzQgMzAwIC05NC42OCAzMDAgLTk0IDMwMCBDLTk0LjU3NiAzMDIuMzg2IC05NS4yMjIgMzA0LjY2NyAtOTYgMzA3IEMtOTcuODEyIDMwNi40MzggLTk3LjgxMiAzMDYuNDM4IC0xMDAgMzA1IEMtMTAyLjY3NCAyOTkuODcyIC0xMDMuMzg3IDI5Ni4wNTYgLTEwMy4zMTIgMjkwLjE4OCBDLTEwMy4zMDggMjg5LjgzNiAtMTAzLjMwOCAyODkuODM2IC0xMDMuMjg3IDI4OC4wNTUgQy0xMDMuMTk5IDI4NC4yMDIgLTEwMi44NTYgMjgwLjU2NyAtMTAyIDI3Ni44MTIgQy05OS4zMjQgMjY0LjgwOCAtMTAxLjc1NyAyNTQuNjIzIC0xMDQuODY1IDI0Mi45MzMgQy0xMDYuMzk0IDIzNy4wOTUgLTEwNy4zNSAyMzIuMDM4IC0xMDcgMjI2IEMtMTA3LjMzIDIyNiAtMTA3LjY2IDIyNiAtMTA4IDIyNiBDLTEwOC44IDE4Ny42IC0xMDguOCAxODcuNiAtMTA0IDE3OCBDLTEwMy43NCAxNzUuOTg1IC0xMDMuNDgyIDE3My45NyAtMTAzLjI0MiAxNzEuOTUzIEMtMTAyLjY4MiAxNjcuNDMyIC0xMDEuMTEyIDE2NC4wNDcgLTk5IDE2MCBDLTk4IDE1OCAtOTggMTU4IC05NyAxNTUuNSBDLTk1Ljg2OSAxNTIuNjcyIC05NC43MDUgMTUwLjU1NyAtOTMgMTQ4IEMtOTIuMzQ1IDE0Ni43OCAtOTEuNzEgMTQ1LjU1IC05MS4wOSAxNDQuMzEyIEMtOTAuOTE1IDE0My45NjMgLTkwLjkxNSAxNDMuOTYzIC05MC4wMjkgMTQyLjE5NSBDLTg5LjY2OSAxNDEuNDcxIC04OS4zMDkgMTQwLjc0NiAtODguOTM4IDE0MCBDLTg4LjU3MyAxMzkuMjc2IC04OC4yMDkgMTM4LjU1MSAtODcuODM0IDEzNy44MDUgQy04Ny42NiAxMzcuNDU1IC04Ny42NiAxMzcuNDU1IC04Ni43NzcgMTM1LjY4OCBDLTg2LjQ2IDEzNS4wNTIgLTg2LjE0MyAxMzQuNDE2IC04NS44MTYgMTMzLjc2MiBDLTg1IDEzMiAtODUgMTMyIC04NCAxMjkgQy04My4zNCAxMjguNDAyIC04Mi42OCAxMjcuODA0IC04MiAxMjcuMTg4IEMtNzkuNTE4IDEyNC40NzMgLTc5LjUzMiAxMjIuNTcxIC03OSAxMTkgQy03OCAxMTggLTc3IDExNyAtNzYgMTE2IEMtNzUuMjY5IDExMy42ODYgLTc0LjU5OSAxMTEuMzUyIC03NCAxMDkgQy03My42NyAxMDguMzQgLTczLjM0IDEwNy42OCAtNzMgMTA3IEMtNzIuNCAxMDQuODI1IC03MS45MzIgMTAyLjY1MyAtNzEuNSAxMDAuNDM4IEMtNzEgOTggLTcxIDk4IC03MCA5NSBDLTY5LjQyOCA5My4xNjggLTY4Ljg1NiA5MS4zMzYgLTY4LjI4NiA4OS41MDMgQy02Ny4xOTggODYgLTY2LjA5OSA4Mi41IC02NSA3OSBDLTY0LjY5NCA3OC4wMjcgLTY0LjM4OSA3Ny4wNTQgLTY0LjA3NCA3Ni4wNTEgQy02Mi45OTEgNzIuNjkxIC02MS45NyA2OS45NTUgLTYwIDY3IEMtNTkuNjcgNjYuMzQgLTU5LjM0IDY1LjY4IC01OSA2NSBDLTU4LjEyNCA2My4yNDggLTU3LjI0OCA2MS40OTYgLTU2LjM3MiA1OS43NDMgQy01NS42NTcgNTguMzE1IC01NC45NDQgNTYuODg2IC01NC4yMyA1NS40NTggQy01Mi41NjIgNTIuMTE4IC01MC44OSA0OC43ODEgLTQ5LjIwNyA0NS40NDkgQy00OC42ODUgNDQuNDE0IC00OC4xNjMgNDMuMzc5IC00Ny42MjUgNDIuMzEyIEMtNDcuMTY0IDQxLjQwMSAtNDYuNzAyIDQwLjQ5IC00Ni4yMjcgMzkuNTUxIEMtNDUuMDM0IDM3LjA3IC00My45OSAzNC41NjggLTQzIDMyIEMtNDIuMzQgMzIgLTQxLjY4IDMyIC00MSAzMiBDLTQwLjM4MSAzMC45MjggLTM5Ljc2MyAyOS44NTUgLTM5LjEyNSAyOC43NSBDLTM4Ljc3NyAyOC4xNDcgLTM4LjQyOSAyNy41NDMgLTM4LjA3IDI2LjkyMiBDLTM3IDI1IC0zNyAyNSAtMzYuMjM4IDIzLjE2IEMtMzQuMzU2IDE5Ljg3NiAtMzEuNzI0IDE3LjM0MiAtMjkuMDYyIDE0LjY4OCBDLTI4LjQ4NiAxNC4xMTIgLTI3LjkwOSAxMy41MzYgLTI3LjMxNCAxMi45NDIgQy0yMC4wMTIgNS44MzcgLTEwLjY5IC0yLjQ4NiAwIDAgWiAiIGZpbGw9IiNGOENDQ0EiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYwMSwxMjkpIi8+DQo8cGF0aCBkPSJNMCAwIEM3LjI2OSAwLjQ3MyAxNC41MTQgMS4xMDIgMjEuNzUgMS45MzggQzIyLjEwMiAxLjk3NSAyMi4xMDIgMS45NzUgMjMuODgxIDIuMTY0IEMyNS41OTcgMi4zNzEgMjcuMzAxIDIuNjc3IDI5IDMgQzI5LjE2NSAzLjMzIDI5LjE2NSAzLjMzIDMwIDUgQzMxLjgyOCA1LjQ5MiAzMS44MjggNS40OTIgMzQuMjUgNS44NzUgQzM4LjI4OSA2LjU5IDQyLjA4NSA3LjYwNiA0NS45ODQgOC44NzUgQzUyLjkxNiAxMS4wNDEgNTkuODk1IDEyLjY0MyA2NyAxNC4xMjUgQzY4LjE2OCAxNC4zNzYgNjkuMzM2IDE0LjYyOCA3MC41MzkgMTQuODg3IEMxMDUuMTc2IDIyLjIyMSAxMzYuMTIgMTguMTk2IDE2OS42OTkgOC4zNzUgQzE3OS45NTYgNS4zODYgMTkwLjAyMSAyLjYzNCAyMDAuNzUgMi4yNSBDMjAxLjUyMiAyLjIwNyAyMDIuMjk0IDIuMTY1IDIwMy4wOSAyLjEyMSBDMjA4LjM3NSAxLjg4MiAyMTMuODE4IDEuODA4IDIxOSAzIEMyMTkuNjYgMy42NiAyMjAuMzIgNC4zMiAyMjEgNSBDMjE5LjE0MiA2Ljk4MyAyMTcuNjE3IDcuOTI3IDIxNC45MDUgOC4yNDggQzIxMi4zNjggOC4yOTUgMjA5Ljg0OCA4LjI2MSAyMDcuMzEyIDguMTg4IEMyMDYuNDMzIDguMTc0IDIwNS41NTMgOC4xNiAyMDQuNjQ2IDguMTQ2IEMyMDIuNDMgOC4xMTEgMjAwLjIxNiA4LjA1OSAxOTggOCBDMTk3LjY3IDggMTk3LjM0IDggMTk3IDggQzE5NyA4LjY2IDE5NyA5LjMyIDE5NyAxMCBDMTk2LjE3IDEwLjEyNCAxOTUuMzQgMTAuMjQ4IDE5NC40ODQgMTAuMzc1IEMxODIuNjM0IDEyLjM1OCAxNzEuMjUyIDE1LjY3NiAxNTkuNzM0IDE5LjA2MiBDMTE3Ljk4OSAzMS4yNDggNzkuNzU2IDI3LjcxOCAzOC43NSAxNC43NSBDMzYuODM1IDE0LjE2MSAzNC45MTkgMTMuNTc3IDMzIDEzIEMzMi4wMzMgMTIuNzAxIDMxLjA2NiAxMi40MDIgMzAuMDcgMTIuMDk0IEMyMS44NSA5LjkyMyAxMy44NDYgOS42ODcgNS4zNzUgOS42MjUgQzQuODA5IDkuNjE4IDQuODA5IDkuNjE4IDEuOTQ1IDkuNTgzIEMtOS4wMTQgOS42NDQgLTE4LjQ0IDEyLjEyNiAtMjguNDQ1IDE2LjQ2NSBDLTMzLjA2MyAxOC40NTkgLTM3LjcxNCAyMC4zNjIgLTQyLjM3NSAyMi4yNSBDLTQzLjIzMiAyMi42MDMgLTQ0LjA4OCAyMi45NTcgLTQ0Ljk3MSAyMy4zMjEgQy01NS44NDQgMjcuNzE5IC01NS44NDQgMjcuNzE5IC02MSAyNiBDLTYxIDI1LjAxIC02MSAyNC4wMiAtNjEgMjMgQy02MC40MzYgMjIuODA1IC02MC40MzYgMjIuODA1IC01Ny41ODIgMjEuODIgQy00OC41MTUgMTguNjIgLTM5LjgxMiAxNS4wNjkgLTMxLjE4OCAxMC44MTIgQy0yMS4wNTkgNS44NDcgLTExLjUwNSAxLjY4MyAwIDIgQzAgMS4zNCAwIDAuNjggMCAwIFogIiBmaWxsPSIjRjlCRkMwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNzgsMTAxKSIvPg0KPHBhdGggZD0iTTAgMCBDNy45MzUgNi4zNDggMTUuNTAyIDEzLjE0NSAyMyAyMCBDMTguODMxIDIwIDE4LjAwOSAxOC4zNDIgMTUuMDYyIDE1LjQzOCBDOS42MiAxMC4yNDggMy44MjMgNS42NCAtMi4xODggMS4xMjUgQy0zLjAxOCAwLjQ5NSAtMy44NDkgLTAuMTM1IC00LjcwNSAtMC43ODMgQy0xMi4wODIgLTYuMjc2IC0xOS4wMjMgLTEwLjcwMSAtMjggLTEzIEMtMjkuNzY1IC0xMy42OTMgLTMxLjUyOSAtMTQuMzg3IC0zMy4yODQgLTE1LjEwNyBDLTU5LjEwMiAtMjUuNTIzIC04OC42MiAtMjcuMjQ5IC0xMTQuNzE4IC0xNi45NzEgQy0xMTguNjkzIC0xNS4yNzkgLTEyMi40NTUgLTEzLjM4NCAtMTI2LjEwOSAtMTEuMDY2IEMtMTI4IC0xMCAtMTI4IC0xMCAtMTMxIC0xMCBDLTEzMSAtOS4wMSAtMTMxIC04LjAyIC0xMzEgLTcgQy0xMzMuMDkgLTUuMDkgLTEzMy4wOSAtNS4wOSAtMTM1LjkzOCAtMi45MzggQy0xNTIuNzk0IDEwLjUzIC0xNjIuODQ5IDI4LjY2NiAtMTY2IDUwIEMtMTY2Ljk5IDQ5LjY3IC0xNjcuOTggNDkuMzQgLTE2OSA0OSBDLTE2OSA0Ny4wMiAtMTY5IDQ1LjA0IC0xNjkgNDMgQy0xNzEuNzU2IDQ0LjM3OCAtMTcyLjQ4OSA0Ni4zNzEgLTE3NCA0OSBDLTE3NC4xNjUgNDkuMTY1IC0xNzQuMTY1IDQ5LjE2NSAtMTc1IDUwIEMtMTc3LjU0MyA2My41NDUgLTE3Ny43MTEgNzguMjg1IC0xNzIuMjQ2IDkxLjAyNyBDLTE3MC40ODIgOTUuMjM2IC0xNjkuNjk0IDk5LjUwNyAtMTY5IDEwNCBDLTE2OS42NiAxMDQgLTE3MC4zMiAxMDQgLTE3MSAxMDQgQy0xODEuNTc0IDg2LjAyNCAtMTg0LjQxMiA2My4zODcgLTE3OS40MzggNDMuMTI1IEMtMTc4LjY3OSA0MC43MzIgLTE3Ny44NjQgMzguMzU3IC0xNzcgMzYgQy0xNzYuNzUzIDM1LjMxMiAtMTc2LjUwNyAzNC42MjQgLTE3Ni4yNTIgMzMuOTE2IEMtMTY2Ljg5NCA4LjIwOCAtMTQ5LjE0MiAtOS41NDkgLTEyNC40NzcgLTIxLjE0MSBDLTgxLjIxMyAtNDAuMDY3IC0zNS45OTUgLTI3LjkxMyAwIDAgWiAiIGZpbGw9IiNENTdEODkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIxMyw4MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuMzc1IDIuODUxIDYuNjM5IDUuODA1IDkuODY3IDguODIgQzI4LjczNCAyNi4zNiA0Ny43OTYgMzguNjEzIDc0LjExNyAzOS43NTggQzc1LjA0NCAzOS44MDEgNzUuOTcxIDM5Ljg0NCA3Ni45MjYgMzkuODg5IEM3OS4xOTggMzkuOTk0IDgxLjQ3IDQwLjA5NiA4My43NDIgNDAuMTk1IEM3OS42NzMgNDIuOTA4IDc2LjUyMyA0Mi41NCA3MS43NDIgNDIuNTA4IEM3MC44ODMgNDIuNTAzIDcwLjAyNCA0Mi40OTggNjkuMTM4IDQyLjQ5MyBDNjIuNTk2IDQyLjM3MyA1Ni44ODIgNDEuNTQ1IDUwLjc0MiAzOS4xOTUgQzQ5Ljc4MyAzOC44NTUgNDguODI0IDM4LjUxNSA0Ny44MzYgMzguMTY0IEMzMi4zODcgMzIuMjcxIDIwLjI3NiAyMS4yNTQgOC4zMDUgMTAuMTk1IEMyLjYxMiA0Ljk4MSAtMy4zNTQgMC4yMDEgLTkuNDk5IC00LjQ2NSBDLTEwLjYzIC01LjMyNyAtMTEuNzU2IC02LjE5NCAtMTIuODc2IC03LjA3IEMtMjcuNTkzIC0xOC41NTYgLTQ1LjA5NiAtMjguMjQ0IC02My4yNTggLTMyLjgwNSBDLTY0LjQ3IC0zMy4xMTkgLTY1LjY4MSAtMzMuNDM0IC02Ni45MyAtMzMuNzU4IEMtOTAuMTAyIC0zOS4xMDIgLTExNy42MzQgLTM3LjgzNyAtMTM5LjMxOSAtMjcuNzA2IEMtMTQxLjUwNyAtMjYuNjg5IC0xNDMuNzM3IC0yNS44NjcgLTE0Ni4wMDggLTI1LjA1NSBDLTE2OC43MjggLTE2LjAyMyAtMTg3LjUyMSAyLjc5NSAtMTk3LjQ0MyAyNC45NTEgQy0xOTguNzYzIDI4LjAxNCAtMjAwLjAyNyAzMS4wOTUgLTIwMS4yNTggMzQuMTk1IEMtMjAwLjkyOCAzNC41MjUgLTIwMC41OTggMzQuODU1IC0yMDAuMjU4IDM1LjE5NSBDLTE5OS43NjMgMzUuMDMgLTE5OS43NjMgMzUuMDMgLTE5Ny4yNTggMzQuMTk1IEMtMTk3LjMxOCAzNC43OSAtMTk3LjM3OSAzNS4zODQgLTE5Ny40NDEgMzUuOTk2IEMtMTk3LjYyMSAzNy43NzIgLTE5Ny43OTYgMzkuNTQ4IC0xOTcuOTY5IDQxLjMyNCBDLTE5OC4xNDQgNDMuMDYzIC0xOTguMzMzIDQ0LjgwMSAtMTk4LjU0NyA0Ni41MzUgQy0yMDEuMDE1IDY4LjI5IC0xOTkuMzMgODkuMjEgLTE5MC40MyAxMDkuMzI0IEMtMTg5LjI1OCAxMTIuMTk1IC0xODkuMjU4IDExMi4xOTUgLTE4OS4yNTggMTE1LjE5NSBDLTE4OC41OTggMTE1LjE5NSAtMTg3LjkzOCAxMTUuMTk1IC0xODcuMjU4IDExNS4xOTUgQy0xODYuMTkxIDExNy40OTkgLTE4NS4xOTQgMTE5LjgzNSAtMTg0LjI1OCAxMjIuMTk1IEMtMTg0LjU4OCAxMjIuODU1IC0xODQuOTE4IDEyMy41MTUgLTE4NS4yNTggMTI0LjE5NSBDLTE4NS4wNTkgMTI2LjA3IC0xODUuMDU5IDEyNi4wNyAtMTg0LjU3IDEyOC4xOTUgQy0xODQuNDIyIDEyOC44OTcgLTE4NC4yNzQgMTI5LjU5OCAtMTg0LjEyMSAxMzAuMzIgQy0xODMuMjU4IDEzMi4xOTUgLTE4My4yNTggMTMyLjE5NSAtMTgxLjM3NSAxMzIuOTI2IEMtMTc3Ljg0NyAxMzUuMDQyIC0xNzcuMjg2IDEzOC43MjcgLTE3Ni4wNyAxNDIuNTA4IEMtMTc1LjgxMSAxNDMuMjY4IC0xNzUuNTUxIDE0NC4wMjggLTE3NS4yODMgMTQ0LjgxMSBDLTE3Mi4xOTIgMTU0LjAwNCAtMTcxLjIzNyAxNjIuNTk3IC0xNzMuMjU4IDE3Mi4xOTUgQy0xNzQuMjQ4IDE3Mi41MjUgLTE3NS4yMzggMTcyLjg1NSAtMTc2LjI1OCAxNzMuMTk1IEMtMTc2LjI3MiAxNzIuMTQyIC0xNzYuMjg2IDE3MS4wODkgLTE3Ni4zMDEgMTcwLjAwNCBDLTE3Ni43OTkgMTUxLjI0NyAtMTgzLjc4NSAxMzcuODI2IC0xOTMuMDc4IDEyMS44MiBDLTE5NS40NiAxMTcuNjk0IC0xOTcuNTMgMTEzLjYzNCAtMTk5LjI1OCAxMDkuMTk1IEMtMTk5LjkxOCAxMDkuNTI1IC0yMDAuNTc4IDEwOS44NTUgLTIwMS4yNTggMTEwLjE5NSBDLTIxMS4xMDIgODAuMjQ4IC0yMTIuNjcxIDQ5LjgwOCAtMTk4LjUwOCAyMC44ODMgQy0xOTQuODQ0IDEzLjczMiAtMTkwLjM5MiA3LjM4MSAtMTg1LjI1OCAxLjE5NSBDLTE4NC41NiAwLjMzNCAtMTgzLjg2MyAtMC41MjcgLTE4My4xNDUgLTEuNDE0IEMtMTMzLjc5NiAtNTkuNTE0IC01MS44NTUgLTQzLjA4OCAwIDAgWiAiIGZpbGw9IiNFOTlCQTUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIyNy4yNTc4MTI1LDc4LjgwNDY4NzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAgMS4zMiAwIDIgMCBDNC4wMzQgMy43MyA1IDUuNjY5IDUgMTAgQzUuNjYgMTAgNi4zMiAxMCA3IDEwIEM3LjQxMyAxMC44ODcgNy44MjUgMTEuNzc0IDguMjUgMTIuNjg4IEM5LjkwMSAxNS44MTMgMTEuNzkzIDE4LjI2MSAxNCAyMSBDMTQgMjEuNjYgMTQgMjIuMzIgMTQgMjMgQzE1LjMyIDIzLjMzIDE2LjY0IDIzLjY2IDE4IDI0IEMxOCAyNC42NiAxOCAyNS4zMiAxOCAyNiBDMTguNTE2IDI2LjIyNyAxOS4wMzEgMjYuNDU0IDE5LjU2MiAyNi42ODggQzIxLjY2MSAyNy44MTcgMjMuMzEzIDI4Ljk5IDI1LjE4OCAzMC40MzggQzMxLjUzOSAzNS4wMjUgMzguMjQxIDM2LjY4MSA0NiAzNiBDNDYuNjYgMzUuMzQgNDcuMzIgMzQuNjggNDggMzQgQzUxLjU3NSAzMi4yMTIgNTUuNTI4IDM0LjIgNTkuMjUgMzUuMTg4IEM2MC4wOTcgMzUuMzk3IDYwLjk0NCAzNS42MDYgNjEuODE2IDM1LjgyMiBDNjYuOTIxIDM3LjE2IDcwLjg4OCAzOC42NDcgNzUgNDIgQzc1IDQyLjY2IDc1IDQzLjMyIDc1IDQ0IEM2OS41ODUgNDQuMTE1IDY0LjM3MSA0My42ODIgNTkgNDMgQzU5LjYzOCA0My4zOTggNjAuMjc2IDQzLjc5NyA2MC45MzQgNDQuMjA3IEM2MS43NiA0NC43MzcgNjIuNTg2IDQ1LjI2NyA2My40MzggNDUuODEyIEM2NC4yNjEgNDYuMzM1IDY1LjA4NSA0Ni44NTcgNjUuOTM0IDQ3LjM5NSBDNjggNDkgNjggNDkgNjkgNTIgQzY0LjA1MSA1Mi4xNzcgNjAuMTY1IDUxLjg2OSA1NS4zNjMgNTAuNTEyIEM1MC4zMyA0OS40MjIgNDUuMTMxIDQ5LjI5NyA0MCA0OSBDNDEuOTk5IDU0LjUyNiA0NC43NDkgNTguNDI4IDQ4LjU3NCA2Mi44ODcgQzUwIDY1IDUwIDY1IDUwIDY5IEM0NCA2NyAzOCA2NSAzMiA2MyBDMzMuNzMyIDY4LjA4MSAzNi43NTkgNzIuMDg0IDM5Ljg5OCA3Ni4zNTkgQzQzIDgwLjY4OSA0MyA4MC42ODkgNDMgODQgQzM2Ljk1NiA4Mi42NCAzMy4zNjUgNzkuMTQzIDI5IDc1IEMyOSA3Ny4zMSAyOSA3OS42MiAyOSA4MiBDMjYuOTI2IDc4Ljg4OSAyNi42NzMgNzcuNzEyIDI2LjM2NyA3NC4xMTMgQzI2LjMyNSA3My42NDQgMjYuMzI1IDczLjY0NCAyNi4xMTMgNzEuMjcxIEMyNi4wMzUgNzAuMjk1IDI1Ljk1NiA2OS4zMTkgMjUuODc1IDY4LjMxMiBDMjUuNzg5IDY3LjMyNCAyNS43MDIgNjYuMzM2IDI1LjYxMyA2NS4zMTggQzI1LjQwMSA2Mi44NzkgMjUuMTk3IDYwLjQ0IDI1IDU4IEMyNC4zNCA1OCAyMy42OCA1OCAyMyA1OCBDMjIuMzI3IDU2LjIzMSAyMS42NjIgNTQuNDYgMjEgNTIuNjg4IEMyMC42MjkgNTEuNzAxIDIwLjI1OCA1MC43MTUgMTkuODc1IDQ5LjY5OSBDMTkgNDcgMTkgNDcgMTkgNDQgQzE4LjM0IDQ0IDE3LjY4IDQ0IDE3IDQ0IEM1LjkzIDMyLjk1NiAwLjAxMSAxOC43NTcgLTAuMTI1IDMuMjUgQy0wLjA4NCAyLjE3OCAtMC4wNDIgMS4xMDUgMCAwIFogIiBmaWxsPSIjRUU5Q0E4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MywxNTkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjQ5IDUuODgyIC0wLjUyNSAxMC4xNDEgLTQgMTUgQy02LjE4OCAxNi4zNzUgLTYuMTg4IDE2LjM3NSAtOSAxNyBDLTkuMzgzIDE3LjA5IC05LjM4MyAxNy4wOSAtMTEuMzIgMTcuNTQ3IEMtMTMuNTQgMTguMDYyIC0xNS43NyAxOC41MzQgLTE4IDE5IEMtMTQuMDQgMTguNjcgLTEwLjA4IDE4LjM0IC02IDE4IEMtNi4zMyAxOS45OCAtNi42NiAyMS45NiAtNyAyNCBDLTcuNjYgMjQgLTguMzIgMjQgLTkgMjQgQy05IDI0LjY2IC05IDI1LjMyIC05IDI2IEMtMTAuNTYyIDI2LjQ4MiAtMTIuMTI0IDI2Ljk2MSAtMTMuNjg4IDI3LjQzOCBDLTE0LjU1OCAyNy43MDQgLTE1LjQyOCAyNy45NzEgLTE2LjMyNCAyOC4yNDYgQy0zMi4wNzggMzIuNjg1IC00OS4yOTggMjkuMjk0IC02NSAyNiBDLTY1Ljg3OSAxOS44NDggLTY1Ljg3OSAxOS44NDggLTY2IDE4IEMtNjUuNjcgMTcuNjcgLTY1LjM0IDE3LjM0IC02NSAxNyBDLTY1LjY2IDE2LjY3IC02Ni4zMiAxNi4zNCAtNjcgMTYgQy02Ny40MTQgMTIuODQgLTY3LjQxNCAxMi44NCAtNjcuNjI1IDguOTM4IEMtNjcuNyA3LjY0NyAtNjcuNzc1IDYuMzU3IC02Ny44NTIgNS4wMjcgQy02Ny45MDEgNC4wMjggLTY3Ljk1IDMuMDI5IC02OCAyIEMtNjcuNjYxIDIuMDM1IC02Ny42NjEgMi4wMzUgLTY1Ljk0NiAyLjIxMiBDLTU3LjkxNiAyLjk2OSAtNDkuOTMzIDMuMTg2IC00MS44NzUgMy4xODUgQy0zOS43NjYgMy4xODcgLTM3LjY1OSAzLjIwNiAtMzUuNTUxIDMuMjI1IEMtMjUuMjg2IDMuMjY3IC0xNC43NDMgMi45MzYgLTQuNzM3IDAuNDM0IEMtMyAwIC0zIDAgMCAwIFogIiBmaWxsPSIjRDk3RDg1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MjgsNDczKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zNDkgMC4wMDEgMC4zNDkgMC4wMDEgMi4xMTggMC4wMDYgQzIuODIgMC4wMDcgMy41MjIgMC4wMDcgNC4yNDUgMC4wMDggQzM0LjYyNyAwLjExNiA2Mi44OTggOS43NDMgODQuNzQzIDMxLjM4MSBDOTQuODMyIDQxLjcwMyAxMDIuMDA3IDUzLjI5MiAxMDcuMTggNjYuNzU2IEMxMDcuNDI4IDY3LjM5OCAxMDcuNjc1IDY4LjAzOSAxMDcuOTMgNjguNzAxIEMxMDkuNTg4IDczLjI4NCAxMTAuMjc4IDc3LjU2NCAxMTAuNzQzIDgyLjM4MSBDMTEwLjA4MyA4Mi4zODEgMTA5LjQyMyA4Mi4zODEgMTA4Ljc0MyA4Mi4zODEgQzEwOC40MTMgODMuMDQxIDEwOC4wODMgODMuNzAxIDEwNy43NDMgODQuMzgxIEMxMDcuNDEzIDgzLjcyMSAxMDcuMDgzIDgzLjA2MSAxMDYuNzQzIDgyLjM4MSBDMTA1Ljc1MyA4Mi4zODEgMTA0Ljc2MyA4Mi4zODEgMTAzLjc0MyA4Mi4zODEgQzEwMy43NTkgODMuMTMgMTAzLjc3NCA4My44NzggMTAzLjc5MSA4NC42NSBDMTA0LjM5NCAxMTcuODkzIDEwMC4yNDcgMTQxLjcxOSA3OS43NDMgMTY4LjM4MSBDNzguMTc5IDE3MC40NDggNzYuNjIyIDE3Mi41MiA3NS4wNzUgMTc0LjYgQzc0LjIxMSAxNzUuNzU2IDczLjMzNCAxNzYuOTAyIDcyLjQ0MiAxNzguMDM3IEM2OS4xMjcgMTgyLjM4OSA2Ny4wNzYgMTg2Ljk0OCA2NS4wNTIgMTkyLjAyNiBDNjMuNTUzIDE5NC43MjQgNjIuNTM4IDE5NS4yNDQgNTkuNzQzIDE5Ni4zODEgQzU3LjU5IDE5OC44NjUgNTYuMTgxIDIwMS40NDQgNTQuNzQzIDIwNC4zODEgQzU0LjIyNiAxOTAuMDE4IDU2LjM5NCAxNzguNzk0IDY0LjU1NSAxNjYuNjk0IEM2Ny4xMjIgMTYzLjk4MSA2OS44NzMgMTYxLjU3NyA3Mi43MTYgMTU5LjE1OCBDNzQuNTkyIDE1Ny41MTMgNzYuMzI3IDE1NS44MDQgNzguMDU1IDE1NC4wMDYgQzgwLjc0MyAxNTEuMzgxIDgwLjc0MyAxNTEuMzgxIDgzLjc0MyAxNTAuMzgxIEM5NC43NTcgMTM1LjkzNCA5OS4xNjEgMTE4LjgyNiA5OC45MyAxMDAuODgxIEM5OC45MyA5OS45MjYgOTguOTI5IDk4Ljk3MSA5OC45MjggOTcuOTg3IEM5OC44OTkgOTMuMTMgOTguNjc2IDg4LjM2OSA5OC4xNjkgODMuNTM3IEM5Ny44NTcgODAuNDk5IDk3Ljc2IDc4LjI4MiA5OC4yNyA3NS4yNDggQzk4Ljk0NyA3MS4xNDYgOTguMTExIDY3LjU0OSA5Ny4zMDUgNjMuNTA2IEM5Ny4xNTggNjIuNzIyIDk3LjAxIDYxLjkzOSA5Ni44NTggNjEuMTMxIEM5Ni40OTYgNTkuMjEzIDk2LjEyMSA1Ny4yOTcgOTUuNzQzIDU1LjM4MSBDOTUuMDgzIDU1LjM4MSA5NC40MjMgNTUuMzgxIDkzLjc0MyA1NS4zODEgQzkzLjI0OCA1NC4yODggOTIuNzUzIDUzLjE5NSA5Mi4yNDMgNTIuMDY5IEM4OS44NjMgNDcuMjMgODYuNjY3IDQzLjEzIDgzLjM1MiAzOC44OTcgQzgxLjc0MyAzNi4zODEgODEuNzQzIDM2LjM4MSA4MS43NDMgMzIuMzgxIEM3NS40MTggMjQuNjI3IDY2LjQzMSAxOS45NzEgNTcuNzQzIDE1LjM4MSBDNTcuMDM1IDE0Ljk4MSA1Ni4zMjggMTQuNTgyIDU1LjU5OCAxNC4xNyBDMzguNzMyIDQuOTg0IDE5Ljk3IDMuMzI3IDEuMTggMi44MTkgQy0wLjMyIDIuNzc1IC0xLjgyMSAyLjczMiAtMy4zMjIgMi42ODggQy02Ljk2NyAyLjU4MiAtMTAuNjEyIDIuNDggLTE0LjI1NyAyLjM4MSBDLTEwLjYzOCAtMS4yMzggLTQuOTAyIDAuMDAyIDAgMCBaICIgZmlsbD0iI0U3OTlBMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODQ0LjI1NzA0OTU2MDU0NjksNDIuNjE4OTU3NTE5NTMxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEM1Ljc0MiAyLjA1MSA5LjExMiA2LjU0OCAxMi42MjUgMTEuMzEyIEMyNS4wNzMgMjcuOTYxIDI1LjA3MyAyNy45NjEgMzUuNjI1IDMwLjkzOCBDMzkuMTI1IDMxLjM3NSAzOS4xMjUgMzEuMzc1IDQyLjYyNSAzMC45MzggQzQ1LjQzOCAyOC41IDQ1LjQzOCAyOC41IDQ3LjYyNSAyNS45MzggQzQ4LjI4NSAyNS42MDggNDguOTQ1IDI1LjI3NyA0OS42MjUgMjQuOTM4IEM0OS4zMTEgMjcuODM4IDQ5LjA3MyAyOS40ODMgNDYuOTkyIDMxLjU5NCBDNDMuODQ4IDMzLjM3OCA0MS41OTEgMzMuMjM0IDM4IDMzLjEyNSBDMzYuODUzIDMzLjA5OCAzNS43MDUgMzMuMDcxIDM0LjUyMyAzMy4wNDMgQzMzLjU2NyAzMy4wMDggMzIuNjEgMzIuOTczIDMxLjYyNSAzMi45MzggQzI4Ljk3OCAzMi45MzggMjcuMDQ0IDMzLjkxOSAyNC42MjUgMzQuOTM4IEMyNC44MTEgMzUuNTM2IDI0Ljk5NiAzNi4xMzQgMjUuMTg4IDM2Ljc1IEMyNS42MjUgMzguOTM4IDI1LjYyNSAzOC45MzggMjQuNjI1IDQxLjkzOCBDMjUuNjE1IDQxLjkzOCAyNi42MDUgNDEuOTM4IDI3LjYyNSA0MS45MzggQzI3LjY4NyA0Mi40NjMgMjcuNjg3IDQyLjQ2MyAyOCA0NS4xMjUgQzI4LjU0MSA0OC40MjQgMjkuMzg1IDUwLjg3OSAzMC42MjUgNTMuOTM4IEMzMC42MjUgNTUuMjU3IDMwLjYyNSA1Ni41NzcgMzAuNjI1IDU3LjkzOCBDMjYuNjY1IDU3LjI3OCAyMi43MDUgNTYuNjE4IDE4LjYyNSA1NS45MzggQzE4LjYyNSA1Ny45MTggMTguNjI1IDU5Ljg5NyAxOC42MjUgNjEuOTM4IEMxNy4zNDYgNjIuMDIgMTYuMDY3IDYyLjEwMyAxNC43NSA2Mi4xODggQzEyLjU3IDYyLjMyOCAxMi41NyA2Mi4zMjggMTAuNjI1IDYyLjkzOCBDOS4zNjcgNjQuOTg0IDkuMzY3IDY0Ljk4NCA4LjYyNSA2Ni45MzggQzguMzgzIDY2LjQxOCA4LjE0IDY1Ljg5OSA3Ljg5MSA2NS4zNjMgQzcuNTU1IDY0LjY2NiA3LjIyIDYzLjk2OSA2Ljg3NSA2My4yNSBDNi43MTMgNjIuOTA4IDYuNzEzIDYyLjkwOCA1Ljg5MSA2MS4xNzYgQzQuNjI1IDU4LjkzOCA0LjYyNSA1OC45MzggMi40NzcgNTYuNTU1IEMwLjE0OCA1My4yNjMgMC4zNzQgNTEuNzA2IDAuNzUgNDcuNzUgQzAuOTkzIDQxLjQxMyAtMC41MDcgMzguMzk2IC00LjAzNSAzMy4yODEgQy03LjE0MiAyNy44NDcgLTUuMzc3IDIxLjgwNSAtNC4zNzUgMTUuOTM4IEMtNC43MDUgMTUuMjc3IC01LjAzNSAxNC42MTggLTUuMzc1IDEzLjkzOCBDLTUuNTIyIDEyLjEyOSAtNS41OTYgMTAuMzE0IC01LjYyNSA4LjUgQy01LjY1MSA3LjUzMiAtNS42NzcgNi41NjQgLTUuNzAzIDUuNTY2IEMtNS4zNzUgMi45MzggLTUuMzc1IDIuOTM4IC00LjAwOCAxLjA4NiBDLTIuMzc1IC0wLjA2MiAtMi4zNzUgLTAuMDYyIDAgMCBaICIgZmlsbD0iI0IzNUY2OSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDI3LjM3NSw0MDYuMDYyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMTk2IDAuOTkzIDAuMzkyIDEuOTg1IDAuNTk0IDMuMDA4IEMzLjg1MyAxOC4yNjkgMTAuNjcyIDI5LjI3IDIxIDQxIEMyMS43MDkgNDEuODQyIDIyLjQxOCA0Mi42ODQgMjMuMTQ4IDQzLjU1MSBDNDQuMTQ2IDY3LjkyMSA3Ny44NjMgODUgMTA5IDkyIEMxMDguNzk1IDkyLjU5NCAxMDguNTkgOTMuMTg5IDEwOC4zNzkgOTMuODAxIEMxMDYuMjk2IDEwMC4yMDggMTA1LjM3IDEwNi4yODIgMTA1IDExMyBDMTA0LjY3IDExMi4wMSAxMDQuMzQgMTExLjAyIDEwNCAxMTAgQzEwMS45NTYgMTA5LjI3NiA5OS45MDUgMTA4LjU3IDk3LjgzMSAxMDcuOTM4IEM5Mi4wOTMgMTA2LjAzNyA4Ni42MjkgMTAzLjQyMiA4MS4xMjUgMTAwLjkzOCBDODAuNDgyIDEwMC42NDggNzkuODM4IDEwMC4zNTkgNzkuMTc1IDEwMC4wNjEgQzY5Ljk4OCA5NS45MjUgNjEuMDAzIDkxLjUxOCA1Mi4xMzMgODYuNzM4IEMzNy40NDcgNzguODQ0IDIyLjQ3IDcwLjg0NiA2LjkzOCA2NC43NSBDNi42MjEgNjQuNjI1IDYuNjIxIDY0LjYyNSA1LjAxNyA2My45OSBDLTEuMTUgNjEuNjk5IC03LjU4NCA2MC40IC0xNCA1OSBDLTEzLjc2MiA1My42MjggLTEzLjUxMyA0OC4yNTcgLTEzLjI1NSA0Mi44ODcgQy0xMy4xNjkgNDEuMDY0IC0xMy4wODYgMzkuMjQgLTEzLjAwNSAzNy40MTcgQy0xMS44NDQgMTEuMjQzIC0xMS44NDQgMTEuMjQzIC03LjA2MiA1LjUgQy02LjU1OCA0Ljg3MSAtNi4wNTQgNC4yNDIgLTUuNTM1IDMuNTk0IEMtMi4wNzQgMCAtMi4wNzQgMCAwIDAgWiBNLTEgMTggQzAuNTY2IDIyLjMwOCAyLjY4MyAyNi4wNjIgNSAzMCBDNC4zNCAyOS42NyAzLjY4IDI5LjM0IDMgMjkgQzQuMjgzIDMzLjgxOSA1Ljk3OCAzNi40NTkgOS41MzUgMzkuOTI2IEMxMC40MjcgNDAuODA0IDExLjMxOCA0MS42ODMgMTIuMjM2IDQyLjU4OCBDMTIuNzAzIDQzLjAzNyAxMi43MDMgNDMuMDM3IDE1LjA2MiA0NS4zMTIgQzE1Ljk5OSA0Ni4yMzEgMTYuOTM2IDQ3LjE0OSAxNy45IDQ4LjA5NiBDMjAuMjU5IDUwLjQwNiAyMi42MjcgNTIuNzA1IDI1IDU1IEMyNS4zMyA1NS4zMyAyNS42NiA1NS42NiAyNiA1NiBDMjUuNTI5IDU1LjU2NyAyNS4wNTkgNTUuMTM0IDI0LjU3NCA1NC42ODggQzIzLjk1MiA1NC4xMzEgMjMuMzI5IDUzLjU3NCAyMi42ODggNTMgQzIyLjA3MyA1Mi40NDMgMjEuNDU4IDUxLjg4NiAyMC44MjQgNTEuMzEyIEMxOSA1MCAxOSA1MCAxNiA1MCBDMTUuNzU2IDQ5LjQyOCAxNS41MTMgNDguODU1IDE1LjI2MiA0OC4yNjYgQzEzLjc3NSA0NS41OTYgMTIuMDE5IDQzLjg2MiA5LjgxMiA0MS43NSBDNi4xMDcgMzguMTQ2IDIuNjk4IDM0LjQyMSAtMC41OSAzMC40MzQgQy0wLjgyMyAzMC4xOTcgLTAuODIzIDMwLjE5NyAtMiAyOSBDLTIuNjYgMjkgLTMuMzIgMjkgLTQgMjkgQy01IDMyLjg3NSAtNSAzMi44NzUgLTUgMzQgQy02LjMyIDM0IC03LjY0IDM0IC05IDM0IEMtOC40NDQgMzcuNTk5IC03LjI1MSAzOC45OTkgLTQuNDM4IDQxLjI1IEMtMy43OTcgNDEuNzcxIC0zLjE1NiA0Mi4yOTIgLTIuNDk2IDQyLjgyOCBDLTIuMDAyIDQzLjIxNSAtMS41MDkgNDMuNjAyIC0xIDQ0IEMtMyA0NyAtMyA0NyAtNiA0OSBDLTUuMzQgNDkuMzMgLTQuNjggNDkuNjYgLTQgNTAgQy00LjY2IDUxLjMyIC01LjMyIDUyLjY0IC02IDU0IEMtNC41MTUgNTQuNjYgLTQuNTE1IDU0LjY2IDMgNTggQzEuNjggNTcuODM1IDEuNjggNTcuODM1IC01IDU3IEMtMS45MSA2MC40MDEgMS43MDEgNjEuNjUxIDUuOTM4IDYzLjE4OCBDNi42NTQgNjMuNDYgNy4zNyA2My43MzMgOC4xMDcgNjQuMDE0IEMxMS42MzMgNjUuMzE3IDE0LjIgNjYgMTggNjYgQzE4IDY2LjY2IDE4IDY3LjMyIDE4IDY4IEMxOC4zMDkgNjguMTQ2IDE4LjMwOSA2OC4xNDYgMTkuODczIDY4Ljg4MyBDNDAuNTk3IDc4LjY2OSA0MC41OTcgNzguNjY5IDQ5LjMxMiA4My40MzggQzUzLjk0MyA4NS45NyA1OC41NjcgODguMTQ5IDYzLjUxNiA4OS45OTIgQzY3LjYyNSA5MS42NTkgNzEuNTEzIDkzLjc2MyA3NS40MzQgOTUuODI4IEM3OCA5NyA3OCA5NyA4MSA5NyBDODEgOTcuNjYgODEgOTguMzIgODEgOTkgQzgzLjg5MiAxMDAuMzIxIDg2Ljc4OSAxMDEuNjMgODkuNjg4IDEwMi45MzggQzkwLjUwNCAxMDMuMzExIDkxLjMyMSAxMDMuNjg0IDkyLjE2MiAxMDQuMDY4IEM5Ni4wNzkgMTA1LjgyOSA5OS42OTggMTA3LjQ0OCAxMDQgMTA4IEMxMDQgMTA3LjAxIDEwNCAxMDYuMDIgMTA0IDEwNSBDMTAyLjAyIDEwNC4zNCAxMDAuMDQgMTAzLjY4IDk4IDEwMyBDOTkuMzIgMTAyLjM0IDEwMC42NCAxMDEuNjggMTAyIDEwMSBDOTQuNDEgOTcuNyA4Ni44MiA5NC40IDc5IDkxIEM4MC42NSA5MS4zMyA4Mi4zIDkxLjY2IDg0IDkyIEM4NC42NiA5MS42NyA4NS4zMiA5MS4zNCA4NiA5MSBDODcuNTQ1IDkxLjYwOCA4OS4wNjMgOTIuMjg3IDkwLjU2MiA5MyBDOTUuOTAyIDk1LjI3IDk5LjM1OCA5NS4wOTIgMTA1IDk0IEMxMDIuNjkzIDkxLjY5MyAxMDEuMjEyIDkxLjI4NSA5OC4xMTcgOTAuMzM2IEM5Ny4xMjMgOTAuMDIzIDk2LjEyOCA4OS43MSA5NS4xMDQgODkuMzg3IEM5NC4wMzggODkuMDUzIDkyLjk3MyA4OC43MTkgOTEuODc1IDg4LjM3NSBDODIuNDEyIDg1LjMxIDczLjU5MiA4MS44NSA2NC44ODkgNzcuMDQzIEM2Mi45IDc1Ljk0NSA2MC44OTYgNzQuODc5IDU4Ljg5MSA3My44MTIgQzQ5LjI4NyA2OC42MzYgNDAuNjgzIDYyLjc0OCAzMi4yOTMgNTUuNzM4IEMzMCA1NCAzMCA1NCAyOCA1NCBDMjcuNzMxIDUzLjQwOCAyNy40NjIgNTIuODE1IDI3LjE4NiA1Mi4yMDUgQzI1Ljk5NyA0OS45OTUgMjQuNzc3IDQ4LjUxIDIzLjAzMSA0Ni43MjMgQzIyLjQ2IDQ2LjEyNiAyMS44ODkgNDUuNTMgMjEuMzAxIDQ0LjkxNiBDMjAuMTAyIDQzLjY4MiAxOC45MDIgNDIuNDUxIDE3LjY5OSA0MS4yMjEgQzE0LjU0IDM3LjkxNSAxMi41MjUgMzUuMzY2IDExIDMxIEM5LjU3NSAyOC41IDguMDA4IDI2LjA5NyA2LjQzOCAyMy42ODggQzYuMjMyIDIzLjM2NSA2LjIzMiAyMy4zNjUgNS4xODkgMjEuNzMyIEM0LjE1NyAyMC4xMzUgMy4wODIgMTguNTY1IDIgMTcgQzEgMTcgMSAxNyAtMSAxOCBaICIgZmlsbD0iI0U1QkZCRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjQwLDE1MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzE5LjE4NCAtMS4wNyA0NC4xMDEgMTkuOTkzIDU3LjYyMSAzMS44NzEgQzYwLjk4NCAzNC44OCA2NC4zMDQgMzcuOTM1IDY3LjYxMiA0MS4wMDQgQzcwLjA0MiA0My4yNDkgNzIuNTAzIDQ1LjQxNiA3NS4wNTUgNDcuNTIzIEM3OCA1MCA3OCA1MCA4MC40NTMgNTIuNTEyIEM4My4zMyA1NS4zMjIgODYuNDEzIDU3LjU5NCA4OS43NSA1OS44MTIgQzkwLjM5MSA2MC4yNCA5MS4wMzIgNjAuNjY3IDkxLjY5MyA2MS4xMDcgQzEwMS4zNDkgNjcuMzYxIDExMi41MjEgNzMuODQxIDEyNC4yMDMgNzQuMzE2IEMxMjUuMTgzIDc0LjM1OCAxMjYuMTYzIDc0LjQgMTI3LjE3MiA3NC40NDMgQzEyOC4xODggNzQuNDgzIDEyOS4yMDMgNzQuNTIyIDEzMC4yNSA3NC41NjIgQzEzMC43NjYgNzQuNTg0IDEzMC43NjYgNzQuNTg0IDEzMy4zNzUgNzQuNjkzIEMxMzUuOTE3IDc0Ljc5OSAxMzguNDU4IDc0LjkwMSAxNDEgNzUgQzE0MSA3NS4zMyAxNDEgNzUuNjYgMTQxIDc2IEMxMzYuMzggNzYuMzMgMTMxLjc2IDc2LjY2IDEyNyA3NyBDMTI4LjA0OCA3Ny4xMzMgMTI5LjA5NiA3Ny4yNjYgMTMwLjE3NiA3Ny40MDIgQzEzMS41NTUgNzcuNTgxIDEzMi45MzQgNzcuNzU5IDEzNC4zMTIgNzcuOTM4IEMxMzUuMDAzIDc4LjAyNSAxMzUuNjkzIDc4LjExMiAxMzYuNDA0IDc4LjIwMSBDMTM5LjQwMSA3OC41OTIgMTQyLjEyNSA3OS4wNDIgMTQ1IDgwIEMxNDYuOTkzIDgwLjAyMiAxNDYuOTkzIDgwLjAyMiAxNDkuMjMgNzkuODc5IEMxNTAuMDMzIDc5LjgzMSAxNTAuODM1IDc5Ljc4MiAxNTEuNjYyIDc5LjczMiBDMTUyLjA3OSA3OS43MDQgMTUyLjA3OSA3OS43MDQgMTU0LjE4OCA3OS41NjIgQzE1NS4wMzIgNzkuNTEgMTU1Ljg3NyA3OS40NTggMTU2Ljc0OCA3OS40MDQgQzE1OC44MzIgNzkuMjc1IDE2MC45MTYgNzkuMTM4IDE2MyA3OSBDMTYzIDc5LjY2IDE2MyA4MC4zMiAxNjMgODEgQzE2My45OSA4MSAxNjQuOTggODEgMTY2IDgxIEMxNjYgODEuNjYgMTY2IDgyLjMyIDE2NiA4MyBDMTY2Ljk5IDgzIDE2Ny45OCA4MyAxNjkgODMgQzE2OSA4My42NiAxNjkgODQuMzIgMTY5IDg1IEMxNjkuNTg3IDg1LjI1NCAxNzAuMTczIDg1LjUwOCAxNzAuNzc3IDg1Ljc3IEMxNzYuOTI3IDg5LjE3NCAxODAuODMyIDk1LjQ5NSAxODMgMTAyIEMxODMuOTAxIDEwNi41NDcgMTg0LjI0NyAxMTEuMDU5IDE4NC40NjUgMTE1LjY4IEMxODQuNTQzIDExNy4xODIgMTg0LjYyMiAxMTguNjg1IDE4NC43MDEgMTIwLjE4OCBDMTg0LjgxOSAxMjIuNTE1IDE4NC45MzYgMTI0Ljg0MiAxODUuMDUgMTI3LjE2OSBDMTg1Ljc5NiAxNDIuMjY4IDE4Ny41OTcgMTU3LjA3MyAxOTAgMTcyIEMxODggMTcxIDE4OCAxNzEgMTg3LjIxOSAxNjguOTggQzE4My4xMjggMTUzLjA4NCAxODIuNzIgMTM2LjY4NyAxODIuNTE3IDEyMC4zNTIgQzE4Mi4yNzcgMTA5LjExOCAxODEuMjUyIDk4LjI1MiAxNzMgOTAgQzE3Mi42NyA5MC42NiAxNzIuNjcgOTAuNjYgMTcxIDk0IEMxNzEgOTEuNjkgMTcxIDg5LjM4IDE3MSA4NyBDMTYxLjMyNiA4My4wNDYgMTUxLjI5MyA4My41NTcgMTQxLjAzOSA4My41NjQgQzEyNi42ODEgODMuNTQyIDExMi45NjIgODIuMDk4IDEwMC4yNSA3NC44MTIgQzk5LjU0NyA3NC40MjQgOTguODQzIDc0LjAzNSA5OC4xMTkgNzMuNjM1IEM4Ny4yNDUgNjcuNDc5IDc4LjEyMiA1OS40ODMgNjkgNTEgQzY2LjM2MSA0OC42MzMgNjMuNjg0IDQ2LjMxNSA2MSA0NCBDNjAuMDgxIDQzLjE5IDU5LjE2MiA0Mi4zODEgNTguMjE1IDQxLjU0NyBDNDIuMzA2IDI3LjY2NyAyNS4xNzIgMTUuMjgzIDQuNzMgOS4zMDEgQzIgOCAyIDggMC42MTMgNS41NDMgQzAgMyAwIDMgMCAwIFogTTEgMSBDMiAzIDIgMyAyIDMgWiAiIGZpbGw9IiNFOEEwQTYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE2NSw2MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuMjcgNS4yNyA2LjI3MiAxNi41OTUgNi4zNzUgMjMuODEyIEM2LjI1NSAyNy42MDkgNS44NSAzMS4xMTUgNSAzNC44MTIgQzMuOTg2IDM5LjI2NCAzLjc0MiA0My42MzYgMy42ODggNDguMTg4IEMzLjY3MSA0OS41MDEgMy42NTQgNTAuODE1IDMuNjM3IDUyLjE2OCBDNC4xMTIgNTcuMTgyIDUuNDA0IDYwLjgyNyA4LjQyNiA2NC45NDEgQzExLjE1IDY2Ljc3MyAxMy41IDY2LjA0NyAxNi42MDkgNjUuNTUxIEMyOC42NTMgNjIuNzc2IDM1LjMxMyA1Mi4yODIgNDIuNDg0IDQyLjk0OSBDNDcuNzMgMzYuMjAzIDQ3LjczIDM2LjIwMyA1Mi4xMjUgMzUuNSBDNTUgMzYgNTUgMzYgNTYuODc1IDM3LjA2MiBDNTkuMTA4IDQwLjkwOCA1OC4xMTYgNDUuMjAzIDU3LjUgNDkuNDM4IEM1NyA1MyA1NyA1MyA1Ny4yNSA1Ni44MTIgQzU3LjM0MiA2MC40OTQgNTYuMjc0IDYyLjU4OCA1NC40MzggNjUuNzUgQzUyLjEyMyA2OS45MTQgNTEuODY3IDcyLjI1MiA1Mi42MjUgNzYuOTM4IEM1My41MzUgODMuMzAxIDUxLjUwOSA4Ni40ODggNDcuNzYyIDkxLjUyNyBDNDMuNTY3IDk3LjQxNSA0My42MzYgMTAyLjk2NiA0My4zNDQgMTEwLjAxNiBDNDMuMjMgMTExIDQzLjExNyAxMTEuOTg1IDQzIDExMyBDNDIuNjcgMTEzLjE2NSA0Mi42NyAxMTMuMTY1IDQxIDExNCBDNDEuMzMgMTA4LjA2IDQxLjY2IDEwMi4xMiA0MiA5NiBDNDEuMTc1IDk2LjMzIDQxLjE3NSA5Ni4zMyAzNyA5OCBDMzYuMDEgOTggMzUuMDIgOTggMzQgOTggQzM0LjExNSA5My4xODggMzQuMjk5IDg5LjkzNCAzNy4yNSA4NiBDMzkuOTkzIDg0LjAwNSA0MS42NTcgODMuMjg3IDQ1IDgzIEM0NC45NTkgODEuNzQyIDQ0LjkxOCA4MC40ODQgNDQuODc1IDc5LjE4OCBDNDQuNzYxIDc1LjcwOSA0NC45NDEgNzUuMDg5IDQ3IDcyIEM0Ni4zNCA3MiA0NS42OCA3MiA0NSA3MiBDNDUuMzMgNzAuMDIgNDUuNjYgNjguMDQgNDYgNjYgQzQ1LjAzNiA2Ni41ODkgNDQuMDcyIDY3LjE3OCA0My4wNzggNjcuNzg1IEM0MS44MDIgNjguNTQ1IDQwLjUyNiA2OS4zMDQgMzkuMjUgNzAuMDYyIEMzOC45MzMgNzAuMjU3IDM4LjkzMyA3MC4yNTcgMzcuMzI4IDcxLjI0NCBDMzIuNDk1IDc0LjA4OSAzMi40OTUgNzQuMDg5IDI5Ljc4NCA3My42MDMgQzI5LjE5NSA3My40MDQgMjguNjA3IDczLjIwNSAyOCA3MyBDMjguMzMgNzEuNjggMjguNjYgNzAuMzYgMjkgNjkgQzI4LjU5OCA2OS4yMjcgMjguNTk4IDY5LjIyNyAyNi41NjIgNzAuMzc1IEMyMC4zNzkgNzMuMTk2IDE0LjczIDc0LjcyNiA4IDczIEM4IDcyLjM0IDggNzEuNjggOCA3MSBDNi42OCA3MC42NyA1LjM2IDcwLjM0IDQgNzAgQzQuMDYyIDY5LjAxIDQuMTI0IDY4LjAyIDQuMTg4IDY3IEM0LjIwNiA2My44MzUgMy44IDYyLjUyNiAyLjUgNTkuNDM4IEMtMC45NCA1MS4wMjUgMC43ODUgNDEuMzQ1IDIuNTQzIDMyLjcwNyBDMy45NTIgMjQuMzYxIDMuMDMzIDE2Ljc4MyAwLjc1NCA4LjY5MSBDMC4wMzcgNi4xMzEgLTAuNTk3IDMuNjI4IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiBNMzEgNjYgQzMwLjY3IDY2Ljk5IDMwLjM0IDY3Ljk4IDMwIDY5IEMzMC45OSA2OC42NyAzMS45OCA2OC4zNCAzMyA2OCBDMzIuMzQgNjcuMzQgMzEuNjggNjYuNjggMzEgNjYgWiAiIGZpbGw9IiNCMTVDNjciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ5NSwzNzEpIi8+DQo8cGF0aCBkPSJNMCAwIEMxMC44OSAwIDIxLjc4IDAgMzMgMCBDMzMgMi42NCAzMyA1LjI4IDMzIDggQzMxLjM1IDggMjkuNyA4IDI4IDggQzI4IDguNjYgMjggOS4zMiAyOCAxMCBDMjkuOTggMTAgMzEuOTYgMTAgMzQgMTAgQzM0LjE4MiAxMC44OCAzNC4zNjQgMTEuNzYxIDM0LjU1MSAxMi42NjggQzM0LjgwMiAxMy44MjkgMzUuMDU0IDE0Ljk5MSAzNS4zMTIgMTYuMTg4IEMzNS41NTYgMTcuMzM2IDM1LjggMTguNDg1IDM2LjA1MSAxOS42NjggQzM2Ljk3MiAyMi45MDIgMzguMjUgMjUuMTYyIDQwIDI4IEM0MCAyOC45OSA0MCAyOS45OCA0MCAzMSBDMzQuMzc1IDMyLjEyNSAzNC4zNzUgMzIuMTI1IDMxIDMxIEMyOC45NDYgMzAuOTI4IDI2Ljg5MSAzMC45MTYgMjQuODM2IDMwLjkzOCBDMjMuNjMyIDMwLjk0NSAyMi40MjggMzAuOTUzIDIxLjE4OCAzMC45NjEgQzIwLjU1OCAzMC45NjcgMjAuNTU4IDMwLjk2NyAxNy4zNzUgMzEgQzE0Ljg4MyAzMS4wMjUgMTIuMzkxIDMxLjA0NiA5Ljg5OCAzMS4wNjIgQzguNzkyIDMxLjA3NCA3LjY4NSAzMS4wODYgNi41NDQgMzEuMDk4IEM0IDMxIDQgMzEgMyAzMCBDMS4xNDIgMzAuMDkgLTAuNzEyIDMwLjI0NiAtMi41NjIgMzAuNDM4IEMtMy41NzQgMzAuNTM5IC00LjU4NiAzMC42NDEgLTUuNjI5IDMwLjc0NiBDLTYuNDExIDMwLjgzIC03LjE5NCAzMC45MTQgLTggMzEgQy03LjU0NCAyOC4zNDIgLTcuMDE1IDI2LjAzNSAtNS45NDUgMjMuNTUxIEMtNC44NTIgMjAuNiAtNC43OTkgMTguMzIyIC00Ljg3NSAxNS4xODggQy00LjkxNiAxMy40NzYgLTQuOTU3IDExLjc2NCAtNSAxMCBDLTEuMzcgMTAgMi4yNiAxMCA2IDEwIEM2IDkuMzQgNiA4LjY4IDYgOCBDMy42OSA4IDEuMzggOCAtMSA4IEMtMC42NyA1LjM2IC0wLjM0IDIuNzIgMCAwIFogIiBmaWxsPSIjRDM3OTgyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NzEsNjA3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42ODggMS43NSAwLjY4OCAxLjc1IDEgNCBDLTAuMzc1IDYgLTAuMzc1IDYgLTIgOCBDLTIuNTYyIDkuOTM3IC0yLjU2MiA5LjkzNyAtMyAxMiBDLTQuMzIgMTYuMjYzIC01Ljg2NiAxNy45NyAtOS41IDIwLjUgQy0xNC40NzMgMjQuMjUzIC0xNy44ODkgMjguMzk2IC0yMS4zMzYgMzMuNTIgQy0yNS44MiAzOS44ODcgLTMyLjE1NiA0MS4zMzUgLTM5LjQ0OSA0Mi42NTIgQy00NC42OTkgNDMuMzY4IC00OS4zMjYgNDMuNDg3IC01NC40MzggNDIgQy01OS40MSA0MC42MDQgLTY0Ljg1MiA0MC4xOSAtNjkuOTE0IDQxLjQ5MiBDLTc3LjU4MyA0My4zNTkgLTg1LjI2OCA0Mi42NzEgLTkyLjA5OCAzOC43NzcgQy05NCAzOCAtOTQgMzggLTk1Ljc2MiAzOC40NjkgQy05OS4yMDYgMzkuMjg2IC0xMDIuMzYyIDM4LjMxNSAtMTA1Ljc1IDM3LjU2MiBDLTEwNi4wOTkgMzcuNDg5IC0xMDYuMDk5IDM3LjQ4OSAtMTA3Ljg2MyAzNy4xMTUgQy0xMDkuNTc3IDM2Ljc1MSAtMTExLjI4OSAzNi4zNzcgLTExMyAzNiBDLTEwOC42MzggMzcuNTE1IC0xMDQuMzg0IDM4LjU4OCAtOTkuODU1IDM5LjQzOCBDLTk5LjU0OSAzOS41MyAtOTkuNTQ5IDM5LjUzIC05OCA0MCBDLTk3LjY3IDQwLjY2IC05Ny4zNCA0MS4zMiAtOTcgNDIgQy0xMDQuMzc5IDQyLjc0NSAtMTA5LjE4MiA0Mi4xODggLTExNS4xODQgMzcuNjY4IEMtMTE3LjM1MyAzNS42NzYgLTExOC44MSAzMy42OTggLTEyMCAzMSBDLTExOS40OTQgMzUuNDI5IC0xMTguMTUxIDM3Ljg0OSAtMTE1IDQxIEMtMTEyLjcwMyA0Mi4yMzcgLTExMC40NjMgNDMuMSAtMTA4IDQ0IEMtMTA4LjMzIDQ0Ljk5IC0xMDguNjYgNDUuOTggLTEwOSA0NyBDLTEwNy4zNSA0Ny4zMyAtMTA1LjcgNDcuNjYgLTEwNCA0OCBDLTEwNC4zMyA0OC45OSAtMTA0LjY2IDQ5Ljk4IC0xMDUgNTEgQy0xMDYuMzIgNTAuNjcgLTEwNy42NCA1MC4zNCAtMTA5IDUwIEMtMTA4LjY3IDQ5LjY3IC0xMDguMzQgNDkuMzQgLTEwOCA0OSBDLTEwOS4wMzEgNDguNjA4IC0xMTAuMDYyIDQ4LjIxNiAtMTExLjEyNSA0Ny44MTIgQy0xMTguNzQ3IDQ0LjkxNiAtMTIyLjMyMSAzOS40NTkgLTEyNS44MTIgMzIuNSBDLTEyNi4yMDYgMzEuNzU0IC0xMjYuNiAzMS4wMDcgLTEyNy4wMDYgMzAuMjM4IEMtMTI5LjkxNCAyNC42MDIgLTEzMS4xNDggMjAuMDY5IC0xMzEuMDYyIDEzLjY4OCBDLTEzMS4wNTMgMTIuODA0IC0xMzEuMDQ0IDExLjkyMSAtMTMxLjAzNSAxMS4wMTIgQy0xMzEuMDI0IDEwLjM0OCAtMTMxLjAxMiA5LjY4NCAtMTMxIDkgQy0xMzAuMzQgOSAtMTI5LjY4IDkgLTEyOSA5IEMtMTI4LjM0IDguMzQgLTEyNy42OCA3LjY4IC0xMjcgNyBDLTEyNi43MzIgNy45MjggLTEyNi40NjQgOC44NTYgLTEyNi4xODggOS44MTIgQy0xMjYuMDkzIDEwLjEyOSAtMTI2LjA5MyAxMC4xMjkgLTEyNS42MTMgMTEuNzMgQy0xMjUgMTQgLTEyNSAxNCAtMTI0LjQ4IDE2LjczOCBDLTEyMi45NDQgMjQuMDY1IC0xMjIuOTQ0IDI0LjA2NSAtMTIwLjIzOCAyNi43NDYgQy0xMTguMjA2IDI4LjA1IC0xMTYuMjI0IDI5LjA2NSAtMTE0IDMwIEMtMTEzLjAxIDMwLjQzMyAtMTEyLjAyIDMwLjg2NiAtMTExIDMxLjMxMiBDLTEwNC44OTkgMzIuNzExIC05OS4wODkgMzIuMDE1IC05MyAzMSBDLTkyLjY5MSAzMS41OTggLTkyLjM4MSAzMi4xOTYgLTkyLjA2MiAzMi44MTIgQy04OC4wMTQgMzcuMTA2IC04Mi4xMjUgMzguMTU4IC03Ni4zNzUgMzguMzc1IEMtNzIuMDkxIDM4LjI0MSAtNjguOTA3IDM2LjczNyAtNjUgMzUgQy02MS40MSAzNC42OTEgLTU4LjkwNCAzNC42MjkgLTU1LjU2MiAzNiBDLTQ4Ljc2OSAzOC42NTEgLTQxLjUwNyAzNi42ODkgLTM1IDM0IEMtMzMuNjYgMzMuMDA5IC0zMi4zMjUgMzIuMDExIC0zMSAzMSBDLTMwLjM0IDMxIC0yOS42OCAzMSAtMjkgMzEgQy0yOC43NzMgMzAuMjM3IC0yOC41NDYgMjkuNDc0IC0yOC4zMTIgMjguNjg4IEMtMjcuMTY4IDI1LjQ3MSAtMjUuOTU1IDIyLjMzMSAtMjQuNjI1IDE5LjE4OCBDLTI0LjQyNSAxOC43MSAtMjQuNDI1IDE4LjcxIC0yMy40MTQgMTYuMjkzIEMtMjIgMTQgLTIyIDE0IC0xOS45MTQgMTMuMzA1IEMtMTkuMjgyIDEzLjIwNCAtMTguNjUxIDEzLjEwNCAtMTggMTMgQy0xNi43NSAxMC45MzggLTE2Ljc1IDEwLjkzOCAtMTYgOSBDLTE1LjAxIDkgLTE0LjAyIDkgLTEzIDkgQy0xMyA4LjM0IC0xMyA3LjY4IC0xMyA3IEMtOC4wOTEgMS40MDkgLTguMDkxIDEuNDA5IC00IDEgQy0zLjAxIDEgLTIuMDIgMSAtMSAxIEMtMC42NyAwLjY3IC0wLjM0IDAuMzQgMCAwIFogIiBmaWxsPSIjRTBBQ0FFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NzcsMjQ3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjMzIDAuMzMgMC4zMyAyIDIgQzIuNjYgMiAzLjMyIDIgNCAyIEM0LjU2MiAzLjkzNyA0LjU2MiAzLjkzNyA1IDYgQzQuNjcgNi4zMyA0LjM0IDYuNjYgNCA3IEM0LjMzIDcuMTY1IDQuMzMgNy4xNjUgNiA4IEM0LjI1IDExLjg3NSA0LjI1IDExLjg3NSAyIDEzIEMyLjk5IDEzLjMzIDMuOTggMTMuNjYgNSAxNCBDMy4zNSAxNS4zMiAxLjcgMTYuNjQgMCAxOCBDMi4zMSAxNy4wMSA0LjYyIDE2LjAyIDcgMTUgQzcuMzYyIDE3LjYwMyA3LjcxNSAyMC4yMDcgOC4wNjIgMjIuODEyIEM4LjE2NiAyMy41NSA4LjI3IDI0LjI4OCA4LjM3NyAyNS4wNDkgQzguODIxIDI4LjQzMiA5LjA5MyAzMC43MjEgOCAzNCBDOCAzMy4zNCA4IDMyLjY4IDggMzIgQzAuNzI2IDMyLjgyOSAtNS45OTEgMzMuODUzIC0xMi45MzggMzYuMTg4IEMtMTkuMzEgMzguMzE0IC0xOS4zMSAzOC4zMTQgLTIzLjEyNSAzNy41NjIgQy0yMy41OTkgMzcuNDcgLTIzLjU5OSAzNy40NyAtMjYgMzcgQy0yNi40MTQgMzcuNDE1IC0yNi44MjcgMzcuODI5IC0yNy4yNTQgMzguMjU2IEMtMjkuNzIxIDQwLjcxOSAtMzIuNjg0IDQxLjkxNCAtMzUuODE2IDQzLjMzNiBDLTM2LjE1NyA0My40OTQgLTM2LjE1NyA0My40OTQgLTM3Ljg3OSA0NC4yOTQgQy00MC4xMDQgNDUuMzI2IC00Mi4zMzMgNDYuMzUxIC00NC41NjIgNDcuMzc1IEMtNDcuNjU3IDQ4LjgwNiAtNTAuNzQ5IDUwLjI0MyAtNTMuODQgNTEuNjg0IEMtNTQuMjI3IDUxLjg2NCAtNTQuMjI3IDUxLjg2NCAtNTYuMTg5IDUyLjc3OCBDLTYxLjA4OCA1NS4wNzEgLTY1LjkzOSA1Ny40NDQgLTcwLjc1NCA1OS45MSBDLTcxLjkyMiA2MC41MDcgLTczLjA5IDYxLjEwNCAtNzQuMjkzIDYxLjcxOSBDLTc2LjQ1OSA2Mi44MzYgLTc4LjYyIDYzLjk2MyAtODAuNzc2IDY1LjEwMSBDLTg2LjMxNyA2Ny45NTYgLTkwLjc0NyA2OS43MSAtOTcgNzAgQy05NyA2OS4wMSAtOTcgNjguMDIgLTk3IDY3IEMtOTMuNzE0IDY0LjgxIC05MC4zMDkgNjMuMzkxIC04Ni42ODggNjEuODc1IEMtNjcuODA1IDUzLjgwNSAtNjcuODA1IDUzLjgwNSAtNjIgNDggQy02Mi41NTQgNDguMyAtNjMuMTA5IDQ4LjYwMSAtNjMuNjggNDguOTEgQy02NC40MDQgNDkuMjkgLTY1LjEyOSA0OS42NzEgLTY1Ljg3NSA1MC4wNjIgQy02Ni4yMzUgNTAuMjU0IC02Ni4yMzUgNTAuMjU0IC02OC4wNTUgNTEuMjIzIEMtNjguMzc2IDUxLjM1MSAtNjguMzc2IDUxLjM1MSAtNzAgNTIgQy03MC42NiA1MS42NyAtNzEuMzIgNTEuMzQgLTcyIDUxIEMtNjMuMjc1IDQ1LjY2MSAtNTQuNjA0IDQwLjQxNCAtNDUuMjU2IDM2LjIxNyBDLTM5LjU1NyAzMy41NSAtMzQuODM5IDMwLjA0MSAtMjkuOTM4IDI2LjEyNSBDLTI5LjE3NCAyNS41MjYgLTI4LjQxIDI0LjkyNiAtMjcuNjIzIDI0LjMwOSBDLTI0LjAyNiAyMS40NzEgLTIwLjUwNCAxOC41ODQgLTE3LjA2NiAxNS41NTUgQy0xNCAxMyAtMTQgMTMgLTEyIDEzIEMtMTIgMTIuMzQgLTEyIDExLjY4IC0xMiAxMSBDLTguMzE1IDYuOTggLTQuMTc0IDMuNTAxIDAgMCBaIE0tMTMuNzUgMjIgQy0xNC4zNTIgMjIuNDc3IC0xNC45NTQgMjIuOTU0IC0xNS41NzQgMjMuNDQ1IEMtMTcuMDU2IDI0LjYyMiAtMTguNTI5IDI1LjgxIC0yMCAyNyBDLTE5LjY3IDI3LjE2NSAtMTkuNjcgMjcuMTY1IC0xOCAyOCBDLTE1Ljc0MiAyNi44MjQgLTEzLjY0NCAyNS42MDggLTExLjUgMjQuMjUgQy0xMC45MDYgMjMuODg5IC0xMC4zMTEgMjMuNTI4IC05LjY5OSAyMy4xNTYgQy02LjcxOCAyMS4yOTkgLTQuOTc2IDE5Ljk2NCAtMyAxNyBDLTcuOTg2IDE3IC0xMC4wNjYgMTkuMDA0IC0xMy43NSAyMiBaIE0tMjQuNjI1IDI0Ljc1IEMtMzUuNzEyIDM0LjA3NSAtNDcuODk0IDQyLjA2OSAtNjAgNTAgQy01OS4zNCA1MC4zMyAtNTguNjggNTAuNjYgLTU4IDUxIEMtNDcuNTAxIDQ1Ljc4NSAtMzguMDYyIDM4LjEyIC0yOC42NzMgMzEuMTggQy0yNyAzMCAtMjcgMzAgLTI1IDI5IEMtMjUgMjguMzQgLTI1IDI3LjY4IC0yNSAyNyBDLTI0LjIzNyAyNi43NTIgLTIzLjQ3NCAyNi41MDUgLTIyLjY4OCAyNi4yNSBDLTE5Ljc2NCAyNC44OSAtMTguNyAyMy42ODQgLTE3IDIxIEMtMjAuOTE4IDIxIC0yMS43MDEgMjIuMTk3IC0yNC42MjUgMjQuNzUgWiBNLTEwLjgxMiAyOS41IEMtMTEuMzkzIDI5LjczMiAtMTEuMzkzIDI5LjczMiAtMTQuMzMyIDMwLjkwNiBDLTE1LjIxMiAzMS4yNjcgLTE2LjA5MyAzMS42MjggLTE3IDMyIEMtMTYuNjcgMzIuNjYgLTE2LjM0IDMzLjMyIC0xNiAzNCBDLTE1LjQyIDMzLjgwNyAtMTQuODQgMzMuNjEzIC0xNC4yNDIgMzMuNDE0IEMtMTMuNDYxIDMzLjE1NCAtMTIuNjggMzIuODkzIC0xMS44NzUgMzIuNjI1IEMtMTEuNDY2IDMyLjQ4OCAtMTEuNDY2IDMyLjQ4OCAtOS4zOTUgMzEuNzkzIEMtNy40NTggMzEuMTUyIC01LjUxMiAzMC41NCAtMy41NjIgMjkuOTM4IEMtMSAyOSAtMSAyOSAxIDI3IEMtMy40NzMgMjYuNjYzIC02LjY4NSAyNy44MzIgLTEwLjgxMiAyOS41IFogTS01OSA0NSBDLTU5LjMzIDQ1LjY2IC01OS42NiA0Ni4zMiAtNjAgNDcgQy01OS4wMSA0Ni42NyAtNTguMDIgNDYuMzQgLTU3IDQ2IEMtNTcuNjYgNDUuNjcgLTU4LjMyIDQ1LjM0IC01OSA0NSBaIE0tNjYgNTMgQy02Ni4zMyA1My42NiAtNjYuNjYgNTQuMzIgLTY3IDU1IEMtNjYuMDEgNTQuNjcgLTY1LjAyIDU0LjM0IC02NCA1NCBDLTY0LjY2IDUzLjY3IC02NS4zMiA1My4zNCAtNjYgNTMgWiBNLTc0IDU4IEMtNzMuNjcgNTguMTY1IC03My42NyA1OC4xNjUgLTcyIDU5IEMtNjkuMzc1IDU4LjA2MiAtNjkuMzc1IDU4LjA2MiAtNjcgNTcgQy02NyA1Ni4zNCAtNjcgNTUuNjggLTY3IDU1IEMtNjkuODk1IDU1IC03MS41OTcgNTYuNDgyIC03NCA1OCBaICIgZmlsbD0iI0VCQ0ZEMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQxLDE4MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMxLjAxIDMuMyAwLjAyIDYuNiAtMSAxMCBDLTEuNjYgMTAgLTIuMzIgMTAgLTMgMTAgQy0zLjIyNyAxMC42MzkgLTMuNDU0IDExLjI3OSAtMy42ODggMTEuOTM4IEMtNSAxNCAtNSAxNCAtNy42MjUgMTQuNzUgQy04LjQwOSAxNC44MzIgLTkuMTkyIDE0LjkxNSAtMTAgMTUgQy0xMC4xNjUgMTQuNTA1IC0xMC4xNjUgMTQuNTA1IC0xMSAxMiBDLTEyLjY1IDEzLjk4IC0xNC4zIDE1Ljk2IC0xNiAxOCBDLTE2LjMzIDE3LjY3IC0xNi4zMyAxNy42NyAtMTggMTYgQy0xOC4xOTMgMTYuNTU0IC0xOC4zODcgMTcuMTA5IC0xOC41ODYgMTcuNjggQy0xOC44NDYgMTguNDA0IC0xOS4xMDcgMTkuMTI5IC0xOS4zNzUgMTkuODc1IEMtMTkuNTAzIDIwLjIzNSAtMTkuNTAzIDIwLjIzNSAtMjAuMTQ4IDIyLjA1NSBDLTIxIDI0IC0yMSAyNCAtMjMgMjYgQy0yMi45NDIgMjYuNzg5IC0yMi44ODQgMjcuNTc4IC0yMi44MjQgMjguMzkxIEMtMjMgMzEgLTIzIDMxIC0yNS4wODIgMzIuOTg0IEMtMjUuNTMzIDMzLjI3NiAtMjUuNTMzIDMzLjI3NiAtMjcuODEyIDM0Ljc1IEMtMjguNzA2IDM1LjM0MyAtMjkuNTk5IDM1LjkzNiAtMzAuNTIgMzYuNTQ3IEMtMzUuMzg3IDM5LjM5OCAtMzkuOTY4IDM5LjI3NSAtNDUuNDggMzkuNTIzIEMtNDguNDExIDM5LjkyIC01MC4xODggNDAuNDExIC01Mi44MzIgNDEuNTI3IEMtNTcuNDIxIDQzLjM2OCAtNjEuNjEyIDQzLjM0MyAtNjYuNSA0My4xODggQy02Ny4zMjIgNDMuMTc0IC02OC4xNDUgNDMuMTYgLTY4Ljk5MiA0My4xNDYgQy03MC45OTUgNDMuMTEyIC03Mi45OTggNDMuMDU4IC03NSA0MyBDLTc1IDQyLjM0IC03NSA0MS42OCAtNzUgNDEgQy03NS41MTYgNDAuNjA4IC03Ni4wMzEgNDAuMjE2IC03Ni41NjIgMzkuODEyIEMtNzcuMDM3IDM5LjIxNCAtNzcuNTExIDM4LjYxNiAtNzggMzggQy03Ny43NzMgMzYuODg2IC03Ny41NDYgMzUuNzcyIC03Ny4zMTIgMzQuNjI1IEMtNzcgMzEgLTc3IDMxIC03OC4yNTggMjkuNDM0IEMtNzkuOTM4IDI4LjA2MiAtNzkuOTM4IDI4LjA2MiAtODMgMjYgQy04MiAyNCAtODIgMjQgLTgwIDIzIEMtODAuNjYgMjIuMDEgLTgxLjMyIDIxLjAyIC04MiAyMCBDLTgwLjY4IDIwIC03OS4zNiAyMCAtNzggMjAgQy03OCAyMC42NiAtNzggMjEuMzIgLTc4IDIyIEMtNzcuNDY0IDIyLjI2OCAtNzYuOTI4IDIyLjUzNiAtNzYuMzc1IDIyLjgxMiBDLTc0IDI0IC03NCAyNCAtNzEuNDM4IDI1LjY4OCBDLTY1LjEyMSAyOC4wOTkgLTU4LjQ3IDI2LjM1NyAtNTIgMjUgQy01MiAyNC4zNCAtNTIgMjMuNjggLTUyIDIzIEMtNTIuNjYgMjIuNjcgLTUzLjMyIDIyLjM0IC01NCAyMiBDLTUxLjM2IDIyIC00OC43MiAyMiAtNDYgMjIgQy00NiAyMi42NiAtNDYgMjMuMzIgLTQ2IDI0IEMtNDQuMDYzIDI0LjA1NCAtNDIuMTI1IDI0LjA5MyAtNDAuMTg4IDI0LjEyNSBDLTM5LjEwOSAyNC4xNDggLTM4LjAzIDI0LjE3MSAtMzYuOTE4IDI0LjE5NSBDLTM0IDI0IC0zNCAyNCAtMzEgMjIgQy0yNy44MTIgMjEuODc1IC0yNy44MTIgMjEuODc1IC0yNSAyMiBDLTI0LjczMSAyMS40MzggLTI0LjQ2MSAyMC44NzYgLTI0LjE4NCAyMC4yOTcgQy0yMi45MjYgMTcuODU2IC0yMS41NDYgMTUuNTYxIC0yMC4wNjIgMTMuMjUgQy0xOS41NTggMTIuNDUxIC0xOS4wNTQgMTEuNjUyIC0xOC41MzUgMTAuODI4IEMtMTguMDI5IDEwLjIyNSAtMTcuNTIyIDkuNjIyIC0xNyA5IEMtMTYuMDEgOSAtMTUuMDIgOSAtMTQgOSBDLTE0IDguMzQgLTE0IDcuNjggLTE0IDcgQy0xMS4wMyA2LjM0IC04LjA2IDUuNjggLTUgNSBDLTUgNS45OSAtNSA2Ljk4IC01IDggQy00LjM0IDggLTMuNjggOCAtMyA4IEMtMi45MzggNy43MTEgLTIuOTM4IDcuNzExIC0yLjYyNSA2LjI1IEMtMS45OTQgMy45NzcgLTEuMTExIDIuMDc1IDAgMCBaICIgZmlsbD0iI0Q2QTBBMSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjIyLDI2NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjY4MSA1LjI5NyAtMy4yMzggOC4zNDUgLTYuNDA2IDEyLjUgQy04LjA1IDE1LjA3OSAtOC42MTMgMTYuOTkyIC05IDIwIEMtMi41NzEgMTUuODU3IC0yLjU3MSAxNS44NTcgMCAxMyBDMC42NiAxMy4zMyAxLjMyIDEzLjY2IDIgMTQgQzEuNjcgMTQuNDk1IDEuNjcgMTQuNDk1IDAgMTcgQy0xLjQ2OCAyMi4yNjUgLTIuMjg4IDI3LjUyNyAtMiAzMyBDLTEuNjc0IDMyLjQ2OSAtMS4zNDggMzEuOTM4IC0xLjAxMiAzMS4zOTEgQzQuMDA3IDIzLjI3OCA0LjAwNyAyMy4yNzggNiAyMSBDNi42NiAyMSA3LjMyIDIxIDggMjEgQzcuNDc1IDI2LjAzIDYuODk0IDMxLjAxOSA2IDM2IEM3Ljk4IDM0LjM1IDkuOTYgMzIuNyAxMiAzMSBDMTIgMzEuNjYgMTIgMzIuMzIgMTIgMzMgQzEyLjY2IDMzIDEzLjMyIDMzIDE0IDMzIEMxNC4xNjUgMzQuNjUgMTQuMTY1IDM0LjY1IDE1IDQzIEMxNS45OSA0MyAxNi45OCA0MyAxOCA0MyBDMTguMzMgMzkuMzcgMTguNjYgMzUuNzQgMTkgMzIgQzE5LjY2IDMyIDIwLjMyIDMyIDIxIDMyIEMyMS4wNjEgMzIuNjM4IDIxLjEyMSAzMy4yNzYgMjEuMTg0IDMzLjkzNCBDMjEuMjY3IDM0Ljc2IDIxLjM1MSAzNS41ODYgMjEuNDM4IDM2LjQzOCBDMjEuNTE5IDM3LjI2MSAyMS42IDM4LjA4NSAyMS42ODQgMzguOTM0IEMyMiA0MSAyMiA0MSAyMyA0MiBDMjMuMDczIDQ0Ljg2MyAyMy4wOTIgNDcuNzAxIDIzLjA2MiA1MC41NjIgQzIzLjA1OCA1MS4zNjkgMjMuMDUzIDUyLjE3NSAyMy4wNDkgNTMuMDA2IEMyMy4wMzcgNTUuMDA0IDIzLjAxOSA1Ny4wMDIgMjMgNTkgQzIyLjM0IDU5IDIxLjY4IDU5IDIxIDU5IEMyMC44MzUgNTcuNjggMjAuODM1IDU3LjY4IDIwIDUxIEMxOS42NyA1My45NyAxOS4zNCA1Ni45NCAxOSA2MCBDMTcuMzUgNTkuMzQgMTUuNyA1OC42OCAxNCA1OCBDMTMuMzQgNTkuNjUgMTIuNjggNjEuMyAxMiA2MyBDOS42ODggNjIuODc1IDkuNjg4IDYyLjg3NSA3IDYyIEM1LjE4OCA1OC45MzggNS4xODggNTguOTM4IDQgNTYgQzMuNzExIDU2LjM0IDMuNzExIDU2LjM0IDIuMjUgNTguMDYyIEMxLjUwOCA1OC43MDIgMC43NjUgNTkuMzQxIDAgNjAgQy0yLjI1IDU5Ljc1IC0yLjI1IDU5Ljc1IC00IDU5IEMtNC4zMyA1Ny42OCAtNC42NiA1Ni4zNiAtNSA1NSBDLTYuNjUgNTUuNjYgLTguMyA1Ni4zMiAtMTAgNTcgQy0xMC4zMyA1NS4zNSAtMTAuNjYgNTMuNyAtMTEgNTIgQy0xMS40NTQgNTIuNDk1IC0xMS45MDggNTIuOTkgLTEyLjM3NSA1My41IEMtMTQgNTUgLTE0IDU1IC0xNiA1NSBDLTE0Ljg3MiA1Mi4yMzIgLTEzLjczNyA1MC43NDQgLTExLjU2MiA0OC42MjUgQy02LjA2NCA0Mi45OTMgLTUuNTEgMzcuNjM2IC01LjMxMiAzMC4xMjUgQy01LjI3OCAyOS4yNDYgLTUuMjQ0IDI4LjM2NyAtNS4yMDkgMjcuNDYxIEMtNS4xMjcgMjUuMzA4IC01LjA2MiAyMy4xNTQgLTUgMjEgQy02LjY1IDIxIC04LjMgMjEgLTEwIDIxIEMtMTAuOTY3IDE3Ljg3OCAtMTAuOTkgMTUuNDc5IC0xMC41NjIgMTIuMjUgQy0xMC41MTIgMTEuODUgLTEwLjUxMiAxMS44NSAtMTAuMjU0IDkuODI4IEMtMTAuMTcgOS4yMjUgLTEwLjA4NiA4LjYyMiAtMTAgOCBDLTEwLjk5IDguMzMgLTExLjk4IDguNjYgLTEzIDkgQy0xNS4wMDkgOC43MjQgLTE3LjAxMiA4LjM5OCAtMTkgOCBDLTE5IDYuMzUgLTE5IDQuNyAtMTkgMyBDLTE4LjM0IDIuNjcgLTE3LjY4IDIuMzQgLTE3IDIgQy0xNyAzLjY1IC0xNyA1LjMgLTE3IDcgQy0xNi4xMDggNi40OTUgLTE1LjIxNiA1Ljk4OSAtMTQuMjk3IDUuNDY5IEMtMTMuMTE1IDQuODEyIC0xMS45MzMgNC4xNTYgLTEwLjc1IDMuNSBDLTEwLjE2MyAzLjE2NiAtOS41NzcgMi44MzIgLTguOTczIDIuNDg4IEMtNS42MTQgMC42MzkgLTMuOTM0IDAgMCAwIFogIiBmaWxsPSIjQTQ1MTVGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4OTAsMjIyKSIvPg0KPHBhdGggZD0iTTAgMCBDMy4wODIgMy4zMjIgNS43MjYgNi42MDggNi41ODIgMTEuMTg0IEM3Ljc5OCAxNS4yNSAxMC4zMjggMTguNzg5IDEyLjU0NyAyMi4zODUgQzEzLjUyMyAyNC4wMjQgMTQuMzk2IDI1LjcyNSAxNS4yNTQgMjcuNDMgQzE0LjkyNCAyOC40MiAxNC41OTQgMjkuNDEgMTQuMjU0IDMwLjQzIEMxMy42OTcgMjkuNDUxIDEzLjE0IDI4LjQ3MyAxMi41NjYgMjcuNDY1IEMxLjQ2MyA4LjI0NSAtMTIuNTE3IC0zLjk3MiAtMzMuOTc3IC0xMC41NjIgQy0zOS44NSAtMTIuMTI2IC00NS42NzYgLTEzLjIzMSAtNTEuNzQ2IC0xMy41NyBDLTUyLjYwMSAtMTMuNjIzIC01My40NTUgLTEzLjY3NiAtNTQuMzM2IC0xMy43MyBDLTg5LjQ5NSAtMTQuODQgLTEyMC40MTUgNC44MjMgLTE0Ni41MTIgMjYuMzU0IEMtMTYyLjkyOCAzOS44NjIgLTE3OS45NTYgNTMuMjk1IC0xOTkuNzQ2IDYxLjQzIEMtMjAwLjU3IDYxLjc3IC0yMDEuMzk0IDYyLjExIC0yMDIuMjQyIDYyLjQ2MSBDLTIwNy41NjIgNjQuNDUzIC0yMTIuMDc4IDY0LjcgLTIxNy43NDYgNjQuNDMgQy0yMTQuNTU4IDYyLjMwNSAtMjEyLjQ4MSA2MS45MjggLTIwOC43NDYgNjEuNDMgQy0yMDguNDE2IDYwLjQ0IC0yMDguMDg2IDU5LjQ1IC0yMDcuNzQ2IDU4LjQzIEMtMjA3LjA4NiA1OC40MyAtMjA2LjQyNiA1OC40MyAtMjA1Ljc0NiA1OC40MyBDLTIwNS43NDYgNTkuMDkgLTIwNS43NDYgNTkuNzUgLTIwNS43NDYgNjAuNDMgQy0xODQuNjMzIDUzLjEzNSAtMTY3LjcyNiAzOS45NzEgLTE1MC41MzEgMjYuMDUzIEMtMTQ1LjI0MSAyMS43ODYgLTEzOS44NTcgMTcuNjUxIC0xMzQuNDM0IDEzLjU1NSBDLTEzMy42MjIgMTIuOTM2IC0xMzIuODEgMTIuMzE3IC0xMzEuOTczIDExLjY4IEMtMTE2Ljk5NyAwLjQzIC0xMTYuOTk3IDAuNDMgLTExMi43NDYgMC40MyBDLTExMi40MTYgLTAuODkgLTExMi4wODYgLTIuMjEgLTExMS43NDYgLTMuNTcgQy0xMTEuMDg2IC0zLjQwNSAtMTExLjA4NiAtMy40MDUgLTEwNy43NDYgLTIuNTcgQy0xMDcuNzQ2IC0zLjU2IC0xMDcuNzQ2IC00LjU1IC0xMDcuNzQ2IC01LjU3IEMtMTAyLjg3MyAtOS42MjQgLTk3LjI3IC0xMS4zNzMgLTkxLjMwOSAtMTMuMzIgQy05MC4zOTMgLTEzLjYzNiAtODkuNDc3IC0xMy45NTIgLTg4LjUzMyAtMTQuMjc3IEMtODMuMzc3IC0xNS45ODggLTc5LjIyNSAtMTYuNzEyIC03My43NDYgLTE2LjU3IEMtNzIuNzU2IC0xNy4yMyAtNzEuNzY2IC0xNy44OSAtNzAuNzQ2IC0xOC41NyBDLTY4LjI4NSAtMTguOTA1IC02OC4yODUgLTE4LjkwNSAtNjUuMzcxIC0xOS4wMiBDLTY0LjMwMiAtMTkuMDYzIC02My4yMzQgLTE5LjEwNiAtNjIuMTMzIC0xOS4xNSBDLTYxLjAxNSAtMTkuMTg2IC01OS44OTggLTE5LjIyMSAtNTguNzQ2IC0xOS4yNTggQy01Ny42NTkgLTE5LjMwNSAtNTYuNTczIC0xOS4zNTIgLTU1LjQ1MyAtMTkuNCBDLTM0LjE0OCAtMjAuMTc3IC0xNS43MjggLTE1LjA2NCAwIDAgWiAiIGZpbGw9IiNERThCOTYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg5OS43NDYwOTM3NSw4Mi41NzAzMTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMi43MDYgLTAuMTg2IDUuMzE2IC0wLjU4MyA4IC0xIEM4IC0wLjM0IDggMC4zMiA4IDEgQzguOTI4IDEuMDgzIDkuODU2IDEuMTY1IDEwLjgxMiAxLjI1IEMxNy4xNzUgMi4xNjEgMjQuNzAxIDMuOTg1IDI5IDkgQzIxLjAwNSAxMi43MzUgMTMuOTQ5IDE1LjU5NyA1IDE1IEMyIDEzIDIgMTMgMS4zMTIgOS44NzUgQzEuMjYxIDkuNDAxIDEuMjYxIDkuNDAxIDEgNyBDLTEuOTE1IDguMDc0IC0zLjc3OCA4Ljc3OCAtNiAxMSBDLTguNjI1IDEwLjYyNSAtOC42MjUgMTAuNjI1IC0xMSAxMCBDLTExLjMzIDExLjMyIC0xMS42NiAxMi42NCAtMTIgMTQgQy0xMC42OCAxNC42NiAtOS4zNiAxNS4zMiAtOCAxNiBDLTggMTcuMzIgLTggMTguNjQgLTggMjAgQy05LjA3MiAyMC41OTggLTEwLjE0NSAyMS4xOTYgLTExLjI1IDIxLjgxMiBDLTEzLjk5IDIzLjM3NCAtMTYuNTMzIDI1LjAyNiAtMTkgMjcgQy0xOSAyNi4zNCAtMTkgMjUuNjggLTE5IDI1IEMtMTkuNjYgMjUgLTIwLjMyIDI1IC0yMSAyNSBDLTIxLjMzIDI1LjY2IC0yMS42NiAyNi4zMiAtMjIgMjcgQy0yMy45OCAyNi42NyAtMjUuOTYgMjYuMzQgLTI4IDI2IEMtMjguMzMgMjYuNjYgLTI4LjY2IDI3LjMyIC0yOSAyOCBDLTMxLjU2MiAyOC42MjUgLTMxLjU2MiAyOC42MjUgLTM0IDI5IEMtMzQgMjguMzQgLTM0IDI3LjY4IC0zNCAyNyBDLTM0LjY2IDI3IC0zNS4zMiAyNyAtMzYgMjcgQy0zNi42MjUgMjQuMTg4IC0zNi42MjUgMjQuMTg4IC0zNyAyMSBDLTM2LjM0IDIwLjAxIC0zNS42OCAxOS4wMiAtMzUgMTggQy0zMy42OCAxOCAtMzIuMzYgMTggLTMxIDE4IEMtMzEgMTcuMDEgLTMxIDE2LjAyIC0zMSAxNSBDLTMxLjM4MiAxNS4wODMgLTMxLjM4MiAxNS4wODMgLTMzLjMxMiAxNS41IEMtMzYgMTYgLTM2IDE2IC0zOSAxNiBDLTM3LjcyNiAxMy45NjIgLTM2LjM4OSAxMS45NjEgLTM1IDEwIEMtMzQuMzQgMTAgLTMzLjY4IDEwIC0zMyAxMCBDLTMzIDguNjggLTMzIDcuMzYgLTMzIDYgQy0zMi4xMiA1LjczNCAtMzEuMjM5IDUuNDY5IC0zMC4zMzIgNS4xOTUgQy0yOS43NTEgNS4wMTkgLTI5Ljc1MSA1LjAxOSAtMjYuODEyIDQuMTI1IEMtMjUuNjY0IDMuNzc3IC0yNC41MTUgMy40MjkgLTIzLjMzMiAzLjA3IEMtMjAuNDkxIDIuMTU4IC0xNy43NTEgMS4xNSAtMTUgMCBDLTE1IDEuNjUgLTE1IDMuMyAtMTUgNSBDLTE0LjM0IDUgLTEzLjY4IDUgLTEzIDUgQy0xMi43NzMgNC4zODEgLTEyLjU0NiAzLjc2MiAtMTIuMzEyIDMuMTI1IEMtOS4yMzkgLTEuODUxIC01LjA5NSAtMC44OTkgMCAwIFogIiBmaWxsPSIjRUZDNEJGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNDIsMjEzKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwIDEuMzIgMCAyIDAgQzUuMTg5IDQuMzQ4IDcuMTc5IDcuNjMgNi45OTIgMTMuMDU1IEM2Ljk3NSAxMy44MzUgNi45NTkgMTQuNjE0IDYuOTQxIDE1LjQxOCBDNi44OTcgMTcuMDQ4IDYuODQ1IDE4LjY3OSA2Ljc4NSAyMC4zMDkgQzYuNjczIDI2LjQ5MSA2LjY3MyAyNi40OTEgOC41MDQgMjkuMzQ0IEMxMS4wMDkgMzMuNzkyIDEwLjIyNiAzOC42MjYgMTAuMDYyIDQzLjYyNSBDMTAuMDAzIDQ1LjcgOS45NTEgNDcuNzc2IDkuOTEgNDkuODUyIEM5Ljg4MSA1MC43NjggOS44NTEgNTEuNjg0IDkuODIxIDUyLjYyNyBDMTAgNTUgMTAgNTUgMTIgNTggQzEyLjEzNyA2MS4wMTYgMTEuOTk2IDYzLjk3NiAxMS44NzUgNjYuOTkyIEMxMi4wMDYgNzAuMTQ1IDEyLjc4MyA3Mi4xMjIgMTQgNzUgQzE0LjI2NiA3Ny4zMTYgMTQuMjY2IDc3LjMxNiAxNC4yNSA3OS41NjIgQzE0LjI1NSA4MC4zMDYgMTQuMjYgODEuMDUgMTQuMjY2IDgxLjgxNiBDMTMuOTY5IDg0LjI1NiAxMy4xNDMgODUuODQ0IDEyIDg4IEMxMS43NSA5MC42MjUgMTEuNzUgOTAuNjI1IDEyIDkzIEMxMi42NiA5My42NiAxMy4zMiA5NC4zMiAxNCA5NSBDMTQuNzI3IDk4LjEgMTQuNjgzIDEwMC44OTUgMTQgMTA0IEMxMi4zNDYgMTA2LjIwNyAxMC41MDcgMTA4LjA1NSA4LjU2MiAxMTAuMDA4IEM2Ljc0NiAxMTIuMzIzIDYuNSAxMTMuNTI5IDYuNSAxMTYuNDM4IEM3IDEyMCA3IDEyMCA4IDEyMSBDMTIuNzE2IDEyMC43NDMgMTYuMTgxIDExOS45OTkgMjAuNDM4IDExNy45NzMgQzI2Ljc4NiAxMTUuMzczIDMyLjc4NiAxMTUuNDgyIDM5LjU2MiAxMTUuNjI1IEM0MC4xNDYgMTE1LjYyNiA0MC4xNDYgMTE1LjYyNiA0My4xIDExNS42MjkgQzUxLjM3MiAxMTUuNzEzIDU5LjE0OCAxMTYuMjY2IDY2LjYyNSAxMjAuMDYyIEM3MC40ODcgMTIxLjg4OCA3My43NTQgMTIyLjYzOSA3OCAxMjMgQzc4IDEyMy42NiA3OCAxMjQuMzIgNzggMTI1IEM3Mi4zMDggMTI1LjMxIDY4LjE5MyAxMjQuNjQgNjIuODgzIDEyMi41NTkgQzYxIDEyMiA2MSAxMjIgNTkgMTIzIEM1OC4wMSAxMjIuMzQgNTcuMDIgMTIxLjY4IDU2IDEyMSBDNTYgMTIwLjY3IDU2IDEyMC4zNCA1NiAxMjAgQzQyLjY3MiAxMTcuMjk5IDI4LjYwNCAxMTcuODg5IDE2IDEyMyBDMTIuNDA3IDEyNC4xOTggOS43NzMgMTI0LjMzMSA2IDEyNCBDMy44MDIgMTIyLjQ5NyAzLjgwMiAxMjIuNDk3IDIgMTIwIEMxLjY1MSAxMTcuMTEgMS41MzIgMTE0LjYxNCAxLjYwOSAxMTEuNzM0IEMxLjYxNSAxMTAuOTQxIDEuNjIxIDExMC4xNDggMS42MjcgMTA5LjMzIEMxLjY0OSAxMDYuODAzIDEuNjk5IDEwNC4yNzcgMS43NSAxMDEuNzUgQzEuNzcgMTAwLjAzNCAxLjc4OCA5OC4zMTggMS44MDUgOTYuNjAyIEMxLjg0OSA5Mi40IDEuOTE4IDg4LjIgMiA4NCBDMi4zMyA4NCAyLjY2IDg0IDMgODQgQzMgODkuMjggMyA5NC41NiAzIDEwMCBDNC4zMiAxMDAgNS42NCAxMDAgNyAxMDAgQzcuMzMgOTguMzUgNy42NiA5Ni43IDggOTUgQzcuMzQgOTUgNi42OCA5NSA2IDk1IEM2LjAxMiA5My45MzggNi4wMjMgOTIuODc2IDYuMDM1IDkxLjc4MSBDNi4wNDUgOTAuMzU0IDYuMDU0IDg4LjkyNyA2LjA2MiA4Ny41IEM2LjA3MSA4Ni44MDQgNi4wNzkgODYuMTA4IDYuMDg4IDg1LjM5MSBDNi4xMDcgODEuMzA0IDUuODA2IDc3LjQzMSA1LjI0MyA3My4zNzYgQzQuODA3IDY5LjExMSA0LjgwMSA2NC44MjkgNC43MDkgNjAuNTQ1IEM0LjQ4NCA1MC4wNjggNC4xNzQgMzkuNzc1IDIuMTY2IDI5LjQ2MiBDMC45NzkgMjMuMzE3IDAuMzE3IDE3LjE2OSAtMC4yNSAxMC45MzggQy0wLjM0MiA5Ljk2NiAtMC40MzQgOC45OTQgLTAuNTI5IDcuOTkyIEMtMC42MDcgNy4wOTYgLTAuNjg1IDYuMiAtMC43NjYgNS4yNzcgQy0wLjgzNiA0LjQ3NSAtMC45MDUgMy42NzQgLTAuOTc4IDIuODQ3IEMtMC45ODUgMi4yMzggLTAuOTkyIDEuNjI4IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNGNUJBQkMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ0NCw1MjIpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMi44MTkgOC45MTggMy4yNzkgMTcuNDc2IDMuMTg4IDI2LjU2MiBDMy4xODcgMjcuODE5IDMuMTg2IDI5LjA3NSAzLjE4NiAzMC4zNjkgQzMuMTQxIDM5LjU3NyAzLjE0MSAzOS41NzcgMiA0MyBDLTEuNjQ0IDQ1LjQyOSAtMy43MTIgNDUuMTYyIC04IDQ1IEMtOCA0NS42NiAtOCA0Ni4zMiAtOCA0NyBDLTE0LjUwMiA0Ni44MzMgLTE4LjUyIDQzLjM0NyAtMjMgMzkgQy0yNi40NjggMzUuMDI4IC0yOS42MzIgMzAuODIgLTMyLjc5NSAyNi42MDQgQy0zNy41MDcgMjAuMzI5IC0zNy41MDcgMjAuMzI5IC00MSAxOCBDLTQ1LjU0MSAxOC41NDEgLTQ1LjU0MSAxOC41NDEgLTQ3IDIwIEMtNDcuMzM1IDI1Ljc4IC00Ny4wMjIgMzEuMzA1IC00NiAzNyBDLTQ2LjMzIDM3LjY2IC00Ni42NiAzOC4zMiAtNDcgMzkgQy00Ny45NDYgNDQuNTU4IC00Ny4yMTQgNDguMTIyIC00NCA1Mi43NSBDLTQxLjE2NiA1Ni45NjEgLTQwLjcyIDU5LjU3MSAtNDEgNjQuNjI1IEMtNDEuMjU0IDY5LjMyNCAtNDEuMDkyIDcxLjcyNiAtMzguMTI1IDc1LjQzOCBDLTM3LjU5MSA3NS45OTMgLTM3LjA1OCA3Ni41NDkgLTM2LjUwOCA3Ny4xMjEgQy0zMi45NzQgODEuNTI1IC0zMi44NTYgODUuOTUyIC0zMy4yNSA5MS4zNzUgQy0zMy4zOTcgOTguMTI5IC0zMS41MjYgMTAxLjIyMyAtMjcgMTA2IEMtMjUuNjQ2IDEwOC43MDkgLTI1LjkzNSAxMTEuMDA5IC0yNiAxMTQgQy0yNy4xMDQgMTExLjg3IC0yOC4wNTIgMTA5Ljg0MyAtMjguODEyIDEwNy41NjIgQy0zMCAxMDUgLTMwIDEwNSAtMzIuNTYyIDEwMi41IEMtMzUuMTM4IDk5Ljg1OCAtMzUuNjkxIDk4LjYgLTM2IDk1IEMtMzYuNjYgOTUgLTM3LjMyIDk1IC0zOCA5NSBDLTM4LjMzIDk1Ljk5IC0zOC42NiA5Ni45OCAtMzkgOTggQy0zOS4wOTggOTcuMjAxIC0zOS4xOTYgOTYuNDAyIC0zOS4yOTcgOTUuNTc4IEMtNDAuMDg1IDg5Ljc5MyAtNDEuMDQ0IDg0LjU2OSAtNDMuMTg4IDc5LjEyNSBDLTQ1Ljc4OSA3MS45NjQgLTQ0LjkzNSA2NS40NDMgLTQ0IDU4IEMtNDQuMTY1IDU4LjE2NSAtNDQuMTY1IDU4LjE2NSAtNDUgNTkgQy00NS45OSA1OSAtNDYuOTggNTkgLTQ4IDU5IEMtNDguMzMgNTcuMzUgLTQ4LjY2IDU1LjcgLTQ5IDU0IEMtNDkuNjYgNTQgLTUwLjMyIDU0IC01MSA1NCBDLTUxLjMzIDU0Ljk5IC01MS42NiA1NS45OCAtNTIgNTcgQy01Mi4zMyA1NyAtNTIuNjYgNTcgLTUzIDU3IEMtNTQuMDM3IDUyLjczMyAtNTQuMTYxIDQ4LjU4MSAtNTQuMTY4IDQ0LjIxNSBDLTU0LjE3MSA0My40NzcgLTU0LjE3NSA0Mi43MzkgLTU0LjE3OCA0MS45NzggQy01NC4xODMgNDAuNDI0IC01NC4xODUgMzguODcgLTU0LjE4NSAzNy4zMTYgQy01NC4xODcgMzQuOTQyIC01NC4yMDYgMzIuNTY4IC01NC4yMjUgMzAuMTkzIEMtNTQuMjI4IDI4LjY4IC01NC4yMyAyNy4xNjYgLTU0LjIzIDI1LjY1MiBDLTU0LjIzOCAyNC45NDUgLTU0LjI0NSAyNC4yMzggLTU0LjI1MiAyMy41MDkgQy01NC4yMzUgMTkuODM3IC01NC4wMjEgMTcuMTIxIC01MiAxNCBDLTUxLjM0IDE0IC01MC42OCAxNCAtNTAgMTQgQy01MCAxMy4zNCAtNTAgMTIuNjggLTUwIDEyIEMtNDcuMDY3IDEwLjUzMyAtNDUuMjggMTAuNjM2IC00MiAxMSBDLTM1LjEzIDEzLjQwNSAtMzEuMzQ5IDE5LjExNyAtMjcuMTQ5IDI0LjY4NyBDLTIyLjAyNiAzMS40MzEgLTE2LjE1NSAzOC4wMzUgLTggNDEgQy01LjEyNSA0MS4xODggLTUuMTI1IDQxLjE4OCAtMyA0MSBDLTAuMTM0IDM2LjE5NCAwLjQwOCAzMi4yMzUgMC4yOTMgMjYuNzU4IEMwLjI5MSAyNi4zNzQgMC4yOTEgMjYuMzc0IDAuMjggMjQuNDI5IEMwLjI2MyAyMS45OTQgMC4yMjYgMTkuNTYgMC4xODggMTcuMTI1IEMwLjE3MiAxNS40NjYgMC4xNTkgMTMuODA3IDAuMTQ2IDEyLjE0OCBDMC4xMTQgOC4wOTkgMC4wNjIgNC4wNDkgMCAwIFogIiBmaWxsPSIjRjZCRkMxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NzAsMzg5KSIvPg0KPHBhdGggZD0iTTAgMCBDNC4wNjUgMi4wMzMgNi44OSAzLjk2MiA5IDggQzkuMTA1IDkuOTczIDkuMTA1IDkuOTczIDguOTM4IDEyLjEyNSBDOC40MDYgMjEuNDAzIDE0Ljk3MSAyOS4yMyAyMC41ODYgMzYuMDIgQzIyLjQyNCAzOC41OTQgMjIuOTE5IDQwLjg1OSAyMyA0NCBDMjAuNSA0MS44MjYgMTkuNTY0IDQwLjI3IDE5IDM3IEMxOC43NTIgMzcuODA0IDE4LjUwNSAzOC42MDkgMTguMjUgMzkuNDM4IEMxNyA0MiAxNyA0MiAxNSA0Mi44NzUgQzEzIDQzIDEzIDQzIDExIDQyIEMxMC42NyA0Mi44MjUgMTAuNjcgNDIuODI1IDkgNDcgQzUuMjY1IDQ2LjUwMiAzLjE4OCA0Ni4xMjUgMCA0NCBDLTAuMjQ4IDQ0Ljk2OSAtMC40OTUgNDUuOTM5IC0wLjc1IDQ2LjkzOCBDLTIgNTAgLTIgNTAgLTMuODc1IDUxLjEyNSBDLTYgNTEgLTYgNTEgLTguMTI1IDQ5LjI1IEMtMTAgNDcgLTEwIDQ3IC0xMiA0NCBDLTEyLjY2IDQ0LjE2NSAtMTIuNjYgNDQuMTY1IC0xNiA0NSBDLTE2LjM5IDM3LjQwMiAtMTUuNjA4IDMxLjE1NSAtMTMgMjQgQy0xMi4zNCAyNC4zMyAtMTEuNjggMjQuNjYgLTExIDI1IEMtMTAuMzc1IDI4LjA2MiAtMTAuMzc1IDI4LjA2MiAtMTAgMzEgQy05LjM0IDMxIC04LjY4IDMxIC04IDMxIEMtOCAyNi4zOCAtOCAyMS43NiAtOCAxNyBDLTYuNjggMTguNjUgLTUuMzYgMjAuMyAtNCAyMiBDLTMuMDEgMjIuNjYgLTIuMDIgMjMuMzIgLTEgMjQgQy0xIDIxLjM2IC0xIDE4LjcyIC0xIDE2IEMtMC4wMSAxNiAwLjk4IDE2IDIgMTYgQzEuMzQgMTAuNzIgMC42OCA1LjQ0IDAgMCBaICIgZmlsbD0iI0I2NjY3NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzIsMjM0KSIvPg0KPHBhdGggZD0iTTAgMCBDMi42ODggMC4xNDIgNS4zNzUgMC4yODkgOC4wNjIgMC40MzggQzguODE1IDAuNDc3IDkuNTY3IDAuNTE2IDEwLjM0MiAwLjU1NyBDMTQuOTQ1IDAuODE2IDE5LjQzNSAxLjMyOSAyNCAyIEMzMy43MDcgMi42NjQgNDMuMzg1IDEuMTg1IDUzIDAgQzUyLjY4OCAyLjM3NSA1Mi42ODggMi4zNzUgNTIgNSBDNDcuODE1IDcuNzkgNDMuOTQxIDguMTAyIDM5IDkgQzQwLjk4IDguODM1IDQwLjk4IDguODM1IDUxIDggQzUxIDEwLjY0IDUxIDEzLjI4IDUxIDE2IEM0OS4zMzUgMTYuNDg3IDQ3LjY2OCAxNi45NjQgNDYgMTcuNDM4IEM0NS4wNzIgMTcuNzA0IDQ0LjE0NCAxNy45NzEgNDMuMTg4IDE4LjI0NiBDMzUuNzYzIDIwLjAwMiAyOC41MjkgMjAuMTU2IDIwLjkzOCAyMC4xMjUgQzE5Ljk4MyAyMC4xMjkgMTkuMDI4IDIwLjEzMyAxOC4wNDUgMjAuMTM3IEMxMi45MzYgMjAuMTMgOC4wMTYgMjAuMDIzIDMgMTkgQzEuNSAxNy4zNzUgMS41IDE3LjM3NSAxIDE1IEMxLjM3NSAxMS4yNSAxLjM3NSAxMS4yNSAyIDggQzEuMzQgOCAwLjY4IDggMCA4IEMwIDUuMzYgMCAyLjcyIDAgMCBaICIgZmlsbD0iI0RBN0U4NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDY2LDUwMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIwLjMxNyAtMC40NTQgMjAuMzE3IC0wLjQ1NCAyNiAyIEMyOSA1LjMyNiAyOSA1LjMyNiAyOSA4IEMyOS4zMyA4LjMzIDI5LjMzIDguMzMgMzEgMTAgQzMxIDEwLjk5IDMxIDExLjk4IDMxIDEzIEMzMS4zMjIgMTIuOTc3IDMxLjMyMiAxMi45NzcgMzIuOTQ5IDEyLjg1OSBDNDIuMDQ4IDEyLjQ5NiA1MS4yMjkgMTQuMDY2IDU4Ljc1IDE5LjUgQzYyLjY4NiAyMi4yNTUgNjYuNzUxIDIyLjk3OSA3MS4zNzUgMjMuOTM4IEM4MS44MzkgMjYuMTYyIDg4LjQzMiAzMC4xNzQgOTUuNzMgMzcuOTkyIEM5OC40ODYgNDAuNDMgMTAxLjM0NSA0MS45MDYgMTA0LjYyNSA0My41NjIgQzExMy4xMDEgNDcuOTEzIDExNy4wMTggNTIuNTc4IDEyMC4zMiA2MS40ODggQzEyMS4zMDggNjUuMTM3IDEyMS4yNzggNjguMjQyIDEyMSA3MiBDMTIwLjY3IDcyIDEyMC4zNCA3MiAxMjAgNzIgQzExOS45MDkgNzEuNjAyIDExOS45MDkgNzEuNjAyIDExOS40NDkgNjkuNTg2IEMxMTcuNDMzIDYxLjA4NiAxMTUuNjAyIDU1LjAxMSAxMDkgNDkgQzEwNi45MTQgNDcuODI1IDEwNC43ODUgNDYuNzIxIDEwMi42MjUgNDUuNjg4IEM5OC40IDQzLjUxMSA5NS4zNDkgNDEuNzA0IDkyLjQzOCAzNy45MzggQzg2LjI3NCAzMC4xMTkgNzcuMzUzIDI3LjgyIDY3Ljg4MyAyNi42MjEgQzYzLjc4IDI1LjczNyA2MC43OTIgMjMuNzQ5IDU3LjMyIDIxLjQ2MSBDNTEuMTEgMTcuNTUxIDQ0LjQxIDE1Ljg2NSAzNy4xNDEgMTUuOTAyIEMzNi4wMjYgMTUuOTA2IDM0LjkxMSAxNS45MDkgMzMuNzYyIDE1LjkxMiBDMzMuMTgyIDE1LjkxNiAzMy4xODIgMTUuOTE2IDMwLjI1IDE1LjkzOCBDMjkuMDc2IDE1Ljk0MiAyNy45MDEgMTUuOTQ3IDI2LjY5MSAxNS45NTEgQzIzLjc5NCAxNS45NjMgMjAuODk3IDE1Ljk3OSAxOCAxNiBDMTggMTYuNjYgMTggMTcuMzIgMTggMTggQzE4LjY2IDE4IDE5LjMyIDE4IDIwIDE4IEMyMCAxOC42NiAyMCAxOS4zMiAyMCAyMCBDMTQuNzIgMjAgOS40NCAyMCA0IDIwIEMzLjY3IDIxLjMyIDMuMzQgMjIuNjQgMyAyNCBDMi4yMjcgMjMuOTY1IDEuNDUzIDIzLjkzIDAuNjU2IDIzLjg5NSBDLTYuMDk0IDIzLjcxOSAtMTAuODI5IDI0LjMwNyAtMTcgMjcgQy0xNy45OSAyNyAtMTguOTggMjcgLTIwIDI3IEMtMTkuNjI3IDI3LjUxOSAtMTkuMjU1IDI4LjAzOSAtMTguODcxIDI4LjU3NCBDLTE0Ljk1OSAzNC4zNDEgLTE0Ljk1OSAzNC4zNDEgLTE1LjE4OCAzOCBDLTE1LjQ1NiAzOC42NiAtMTUuNzI0IDM5LjMyIC0xNiA0MCBDLTIyLjc1IDM5LjEyNSAtMjIuNzUgMzkuMTI1IC0yNSAzOCBDLTI2LjM2NiA0NC4zMzIgLTI2LjM2NiA0NC4zMzIgLTI0LjU2MiA0Ny42MjUgQy0yNC4wNDcgNDguNDA5IC0yMy41MzEgNDkuMTkyIC0yMyA1MCBDLTIyLjgxMiA1Mi44MTIgLTIyLjgxMiA1Mi44MTIgLTIzIDU1IEMtMjMuMjM2IDU0LjQ3MyAtMjMuNDcyIDUzLjk0NiAtMjMuNzE1IDUzLjQwMiBDLTI1LjcyIDQ5LjY1NCAtMjguMjk2IDQ2LjI4NSAtMzAuODExIDQyLjg2NSBDLTMzLjEzNCAzOS42MDYgLTM0LjU3MyAzNy4wMDUgLTM1IDMzIEMtMjguMDM5IDMzLjM4NyAtMjMuMDYxIDM1LjYzNCAtMTcgMzkgQy0xOC45OTkgMzMuNDc0IC0yMS43NDkgMjkuNTcyIC0yNS41NzQgMjUuMTEzIEMtMjcgMjMgLTI3IDIzIC0yNyAxOSBDLTE2LjkyNCAxOC41MzQgLTcuNzg4IDE5Ljg4OSAyIDIyIEMtMy4yMDMgMTYuNjQ2IC0zLjIwMyAxNi42NDYgLTYuMzEyIDE0Ljc1IEMtNy4xOTkgMTQuMTczIC04LjA4NiAxMy41OTUgLTkgMTMgQy05IDEyLjY3IC05IDEyLjM0IC05IDEyIEMtMy4wODcgMTEuNzQzIDIuMjM5IDEyLjcwMiA4IDE0IEM3LjQwMiAxMy40MDIgNi44MDQgMTIuODA0IDYuMTg4IDEyLjE4OCBDNC40NTggMTAuNDU4IDIuNzI5IDguNzI5IDEgNyBDOC44MTkgNy40NjYgMTYuMzY0IDguMjI1IDI0IDEwIEMyMi4wMiA5LjAxIDIwLjA0IDguMDIgMTggNyBDMTggNi42NyAxOCA2LjM0IDE4IDYgQzE5LjE1NSA1LjgzNSAxOS4xNTUgNS44MzUgMjUgNSBDMTYuNzIyIDMuMTY5IDguNDA2IDIuMDUzIDAgMSBDMCAwLjY3IDAgMC4zNCAwIDAgWiAiIGZpbGw9IiNBOTU4NjIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExMCwxODkpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMi44NzMgMy4yMDkgLTUuMjEgNC42OTIgLTkuMjUgNi4xMjUgQy0yNi40NjkgMTIuOTgzIC00MC45MjcgMjUuNDEzIC01NC44NjcgMzcuMzMyIEMtNTkuNTEzIDQxLjMwMSAtNjQuMjQzIDQ1LjE2NSAtNjkgNDkgQy02OS44NjIgNDkuNjk3IC03MC43MjUgNTAuMzk1IC03MS42MTMgNTEuMTEzIEMtNzIuNDIyIDUxLjc1NyAtNzMuMjMgNTIuNCAtNzQuMDYyIDUzLjA2MiBDLTc0Ljc3NSA1My42MzEgLTc1LjQ4OCA1NC4xOTkgLTc2LjIyMyA1NC43ODUgQy03OCA1NiAtNzggNTYgLTgwIDU2IEMtODAgNTcuMzIgLTgwIDU4LjY0IC04MCA2MCBDLTg4LjA2MyA2Ni41OTUgLTk4LjQ2NyA3MC45NiAtMTA4IDc1IEMtMTA4LjQ3NyA3NS4yMTggLTEwOC40NzcgNzUuMjE4IC0xMTAuODkxIDc2LjMyNCBDLTEyMi41NTQgODAuODY1IC0xMzUuNzEzIDc5LjM0MyAtMTQ4IDc5IEMtMTQ4IDc4LjY3IC0xNDggNzguMzQgLTE0OCA3OCBDLTE0Ni4zNSA3Ny44MzUgLTE0Ni4zNSA3Ny44MzUgLTEzOCA3NyBDLTE0MC45NyA3Ni4zNCAtMTQzLjk0IDc1LjY4IC0xNDcgNzUgQy0xNDcgNzQuMzQgLTE0NyA3My42OCAtMTQ3IDczIEMtMTQ4LjE4MyA3Mi44ODQgLTE0OS4zNjcgNzIuNzY4IC0xNTAuNTg2IDcyLjY0OCBDLTE1NC41MzQgNzIuMTQ4IC0xNTcuOTIxIDcxLjEyNiAtMTYxLjYyNSA2OS42MjUgQy0xNjIuMjQ1IDY5LjM3NCAtMTYyLjg2NiA2OS4xMjMgLTE2My41MDUgNjguODY0IEMtMTY5LjU2MSA2Ni4zMzUgLTE3NS4zNTQgNjMuMzEgLTE4MS4xODggNjAuMzEyIEMtMTg4LjcyOCA1Ni40NDUgLTE5NS41NzUgNTMuMzIyIC0yMDQgNTIgQy0yMDQuODE5IDUxLjgxNyAtMjA1LjYzNyA1MS42MzQgLTIwNi40OCA1MS40NDUgQy0yMDkuMTM2IDUwLjk3NiAtMjExLjU1NyA1MC45MzUgLTIxNC4yNSA1MSBDLTIxNS44MzMgNTEuMDM3IC0yMTcuNDE3IDUxLjA0NyAtMjE5IDUxIEMtMjE5LjMzIDUwLjY3IC0yMTkuNjYgNTAuMzQgLTIyMCA1MCBDLTIyNy4zNTQgNDkuNTUgLTIzMy42NjYgNTAuODY5IC0yNDAuNzUgNTIuNzUgQy0yNDEuODA4IDUzLjAyMiAtMjQyLjg2NSA1My4yOTMgLTI0My45NTUgNTMuNTczIEMtMjUwLjUxOSA1NS4yNzggLTI1Ny4wMDEgNTcuMTI2IC0yNjMuNDE0IDU5LjMzNiBDLTI2Ni4zNTYgNjAuMDkxIC0yNjguOTc1IDYwLjExNSAtMjcyIDYwIEMtMjcxIDU4IC0yNzEgNTggLTI2OC42MTQgNTcuMDcgQy0yNjUuMTYyIDU2LjAzOCAtMjYxLjcwOSA1NS4wMDggLTI1OC4yNSA1NCBDLTI1Ny42NjMgNTMuODIyIC0yNTcuNjYzIDUzLjgyMiAtMjU0LjY5MSA1Mi45MjIgQy0yMjQuMTgyIDQzLjkyNyAtMTk5LjQzIDQ3LjgxNiAtMTcxLjc1MiA2Mi4yMTYgQy0xNTkuMTggNjguNzEgLTE0OC42MjYgNzEuMzI5IC0xMzQuNDM4IDcxLjQzOCBDLTEzMy4zMTQgNzEuNDQ4IC0xMzIuMTkgNzEuNDU4IC0xMzEuMDMyIDcxLjQ2OSBDLTEwMS4zNzUgNzEuMTU3IC03Ny44NjQgNTMuNjY5IC01Ni40OCAzNC45MjYgQy00Ny43NDcgMjcuMjc4IC0zOC42MjkgMjAuNDg1IC0yOSAxNCBDLTI4LjM1NCAxMy41NjUgLTI3LjcwOSAxMy4xMyAtMjcuMDQzIDEyLjY4MiBDLTcuNDc2IC0wLjQwNyAtNy40NzYgLTAuNDA3IDAgMCBaICIgZmlsbD0iI0QwN0Q4NSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODA2LDYyKSIvPg0KPHBhdGggZD0iTTAgMCBDMS4yODMgMy44NDggMC40MzQgNC43NjQgLTEuMjUgOC4zNzUgQy0xMC4wNjMgMjkuMDIxIC05LjUyMyA1My4xNDcgLTEuMjA1IDczLjk5MiBDMi43OTcgODIuOTM3IDguNzM4IDkxLjgzNSAxNS43NSA5OC42ODggQzIwLjY0MSAxMDMuNzE1IDIyLjQ5MiAxMTAuMTIxIDI0LjM0IDExNi43NTQgQzI1IDExOSAyNSAxMTkgMjYuMTg4IDEyMS42MjUgQzI3LjM4OCAxMjUuMTM0IDI3LjEyNSAxMjguMzAzIDI3IDEzMiBDMjUuNjggMTMyLjMzIDI0LjM2IDEzMi42NiAyMyAxMzMgQzIyLjMyOSAxMzEuMjEgMjEuNjY0IDEyOS40MTggMjEgMTI3LjYyNSBDMjAuNjI5IDEyNi42MjcgMjAuMjU4IDEyNS42MyAxOS44NzUgMTI0LjYwMiBDMTkgMTIyIDE5IDEyMiAxOSAxMjAgQzE4LjM2MSAxMTkuNzMyIDE3LjcyMSAxMTkuNDY0IDE3LjA2MiAxMTkuMTg4IEMxNSAxMTggMTUgMTE4IDE0IDExNSBDMTMuMzQgMTE1IDEyLjY4IDExNSAxMiAxMTUgQzkuOTkzIDExMS4zNzkgNy45OTYgMTA3Ljc1MiA2IDEwNC4xMjUgQzUuNDI4IDEwMy4wOTIgNC44NTUgMTAyLjA2IDQuMjY2IDEwMC45OTYgQzMuNzI0IDEwMC4wMSAzLjE4MyA5OS4wMjQgMi42MjUgOTguMDA4IEMyLjM3NCA5Ny41NTIgMi4zNzQgOTcuNTUyIDEuMTAyIDk1LjI0NyBDMCA5MyAwIDkzIDAgOTEgQy0wLjY2IDkxIC0xLjMyIDkxIC0yIDkxIEMtMTAuNjA2IDcwLjk4NCAtMTMuODEyIDUyLjc4NCAtMTMgMzEgQy0xMi4zNCAzMS45OSAtMTEuNjggMzIuOTggLTExIDM0IEMtMTAuODc2IDMyLjg4NiAtMTAuNzUzIDMxLjc3MyAtMTAuNjI1IDMwLjYyNSBDLTkuMTM2IDE5LjA4MyAtNS43NzYgMTAuMDcgMCAwIFogIiBmaWxsPSIjRUQ5Q0E3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MCwxMDMpIi8+DQo8cGF0aCBkPSJNMCAwIEM3LjkzNSA2LjM0OCAxNS41MDIgMTMuMTQ1IDIzIDIwIEMxOC44MzEgMjAgMTguMDA5IDE4LjM0MiAxNS4wNjIgMTUuNDM4IEM5LjYyIDEwLjI0OCAzLjgyMyA1LjY0IC0yLjE4OCAxLjEyNSBDLTMuMDE4IDAuNDk1IC0zLjg0OSAtMC4xMzUgLTQuNzA1IC0wLjc4MyBDLTEyLjA4MiAtNi4yNzYgLTE5LjAyMyAtMTAuNzAxIC0yOCAtMTMgQy0yOS43NjUgLTEzLjY5MyAtMzEuNTI5IC0xNC4zODcgLTMzLjI4NCAtMTUuMTA3IEMtNDguNDY5IC0yMS4yMzMgLTYzLjI5MyAtMjMuMzYyIC03OS42MjUgLTIzLjQzOCBDLTgwLjg5NCAtMjMuNDQ4IC04Mi4xNjIgLTIzLjQ1OCAtODMuNDY5IC0yMy40NjggQy05MC4wMTEgLTIzLjQwNyAtOTUuNjcyIC0yMi45MjQgLTEwMS44MyAtMjAuNjQxIEMtMTA0LjMzIC0xOS45MDMgLTEwNi40MDIgLTE5LjkwMyAtMTA5IC0yMCBDLTExMi43NSAtMjAgLTExMy45NzggLTE5Ljc3IC0xMTcuMTg4IC0xOC4yNSBDLTExNy45NzggLTE3Ljg4MSAtMTE4Ljc2OCAtMTcuNTEzIC0xMTkuNTgyIC0xNy4xMzMgQy0xMjAuMzggLTE2Ljc1OSAtMTIxLjE3OCAtMTYuMzg1IC0xMjIgLTE2IEMtMTIzLjQ1OCAtMTUuMzczIC0xMjQuOTE2IC0xNC43NDggLTEyNi4zNzUgLTE0LjEyNSBDLTEyNy45MTkgLTEzLjQyMSAtMTI5LjQ2IC0xMi43MTMgLTEzMSAtMTIgQy0xMzEuODMxIC0xMS42MzkgLTEzMi42NjMgLTExLjI3OCAtMTMzLjUyIC0xMC45MDYgQy0xNDMuMzE5IC02LjIgLTE1MC4xMiAxLjc0NyAtMTU3LjQ1NCA5LjU0NiBDLTE1OC41OTggMTAuNzM1IC0xNTkuNzk1IDExLjg3MyAtMTYxIDEzIEMtMTYxLjY2IDEzIC0xNjIuMzIgMTMgLTE2MyAxMyBDLTE2MS44MDMgNy4zODUgLTE1OS44OSA0LjEwMyAtMTU1LjY4OCAwLjEyNSBDLTE1NS4xNTUgLTAuMzkgLTE1NC42MjIgLTAuOTA0IC0xNTQuMDczIC0xLjQzNSBDLTEwOS40MjQgLTQzLjQ3NSAtNDUuNTYxIC0zNS4zMzIgMCAwIFogIiBmaWxsPSIjQ0M3NjgxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMTMsODApIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjM3NSAyLjg1MSA2LjYzOSA1LjgwNSA5Ljg2NyA4LjgyIEMyOC43MzQgMjYuMzYgNDcuNzk2IDM4LjYxMyA3NC4xMTcgMzkuNzU4IEM3NS4wNDQgMzkuODAxIDc1Ljk3MSAzOS44NDQgNzYuOTI2IDM5Ljg4OSBDNzkuMTk4IDM5Ljk5NCA4MS40NyA0MC4wOTYgODMuNzQyIDQwLjE5NSBDNzkuNjczIDQyLjkwOCA3Ni41MjMgNDIuNTQgNzEuNzQyIDQyLjUwOCBDNzAuODgzIDQyLjUwMyA3MC4wMjQgNDIuNDk4IDY5LjEzOCA0Mi40OTMgQzYyLjU5NiA0Mi4zNzMgNTYuODgyIDQxLjU0NSA1MC43NDIgMzkuMTk1IEM0OS43ODMgMzguODU1IDQ4LjgyNCAzOC41MTUgNDcuODM2IDM4LjE2NCBDMzIuMzg3IDMyLjI3MSAyMC4yNzYgMjEuMjU0IDguMzA1IDEwLjE5NSBDMi42MTIgNC45ODEgLTMuMzU0IDAuMjAxIC05LjQ5OSAtNC40NjUgQy0xMC42MyAtNS4zMjcgLTExLjc1NiAtNi4xOTQgLTEyLjg3NiAtNy4wNyBDLTI3LjU5MyAtMTguNTU2IC00NS4wOTYgLTI4LjI0NCAtNjMuMjU4IC0zMi44MDUgQy02NC40NyAtMzMuMTE5IC02NS42ODEgLTMzLjQzNCAtNjYuOTMgLTMzLjc1OCBDLTkwLjEwMiAtMzkuMTAyIC0xMTcuNjM0IC0zNy44MzcgLTEzOS4zMTkgLTI3LjcwNiBDLTE0MS41MDcgLTI2LjY4OSAtMTQzLjczNyAtMjUuODY3IC0xNDYuMDA4IC0yNS4wNTUgQy0xNjkuMzQyIC0xNS43NzkgLTE4OC4wNzUgMy42MTQgLTE5OC4xOTUgMjYuMzIgQy0yMDEuMDg1IDMzLjA5MSAtMjAyLjk3MyAzOS45NDEgLTIwNC4yNTggNDcuMTk1IEMtMjA0LjM0NCA0Ny42NDggLTIwNC4zNDQgNDcuNjQ4IC0yMDQuNzgxIDQ5LjkzOCBDLTIwNS4yODcgNTMuMzk3IC0yMDUuMzg3IDU2LjY4MSAtMjA1LjM5MSA2MC4xNzYgQy0yMDUuMzkxIDYwLjUwMyAtMjA1LjM5MSA2MC41MDMgLTIwNS4zOTQgNjIuMTU2IEMtMjA1LjM5NCA2My41MzMgLTIwNS4zOTIgNjQuOTExIC0yMDUuMzg4IDY2LjI4OCBDLTIwNS4zODMgNjguMzYgLTIwNS4zODggNzAuNDMxIC0yMDUuMzk1IDcyLjUwMiBDLTIwNS4zOTggODAuMTE3IC0yMDUuMTM1IDg3LjYyNyAtMjA0LjI1OCA5NS4xOTUgQy0yMDQuOTE4IDk0Ljg2NSAtMjA1LjU3OCA5NC41MzUgLTIwNi4yNTggOTQuMTk1IEMtMjEzLjkwMiA3MS4xNjQgLTIwOC45MyA0Mi4xNjggLTE5OC41MDggMjAuODgzIEMtMTk0Ljg0NCAxMy43MzIgLTE5MC4zOTIgNy4zODEgLTE4NS4yNTggMS4xOTUgQy0xODQuNTYgMC4zMzQgLTE4My44NjMgLTAuNTI3IC0xODMuMTQ1IC0xLjQxNCBDLTEzMy43OTYgLTU5LjUxNCAtNTEuODU1IC00My4wODggMCAwIFogIiBmaWxsPSIjQUU3NjdCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMjcuMjU3ODEyNSw3OC44MDQ2ODc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMS44MTcgMS45MzYgMy40MDUgMy44NzMgNSA2IEM0LjM0IDYgMy42OCA2IDMgNiBDMy41MzEgNi43OTcgNC4wNjIgNy41OTMgNC42MDkgOC40MTQgQzUuNjc0IDEwLjAxMiA1LjY3NCAxMC4wMTIgMTEgMTggQzExLjM3NCAxOC41MyAxMS4zNzQgMTguNTMgMTMuMjY2IDIxLjIxMSBDMTUgMjQgMTUgMjQgMTUgMjcgQzE1LjY2IDI3IDE2LjMyIDI3IDE3IDI3IEMxOC44NzYgMzMuOTcxIDIwLjY1IDQwLjc2OCAyMSA0OCBDMjAuMzQgNDguNjYgMTkuNjggNDkuMzIgMTkgNTAgQzE4LjY0OCA0OC45OTYgMTguMjk2IDQ3Ljk5MiAxNy45MzQgNDYuOTU3IEMxMy4wNCAzMy4yNzUgNy41MDQgMjEuMzQ0IC0zIDExIEMtMy42OTkgMTAuMzAzIC00LjM5NyA5LjYwNSAtNS4xMTcgOC44ODcgQy0xMy40NzEgMS4wMDggLTIzLjQwNSAtNC42OSAtMzQgLTkgQy0zNCAtOS42NiAtMzQgLTEwLjMyIC0zNCAtMTEgQy0zNC43MjQgLTExLjEyMSAtMzUuNDQ5IC0xMS4yNDIgLTM2LjE5NSAtMTEuMzY3IEMtNDEuMjg1IC0xMi4yNDkgLTQ2LjE0OSAtMTMuMTY0IC01MSAtMTUgQy01MC42NyAtMTUuNjYgLTUwLjM0IC0xNi4zMiAtNTAgLTE3IEMtNDkuMzQgLTE3IC00OC42OCAtMTcgLTQ4IC0xNyBDLTQ4LjMzIC0xOC4zMiAtNDguNjYgLTE5LjY0IC00OSAtMjEgQy0zMi44NDkgLTI0Ljg2MiAtMTEuMjA3IC0xMC4zMTEgMCAwIFogIiBmaWxsPSIjRjBBOEIwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MjMsNzEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjcyMiAwLjYzOSAxLjQ0NCAxLjI3OSAyLjE4OCAxLjkzOCBDNC45ODIgMy45ODcgNi42MTcgNC42MTMgMTAgNSBDMTIuMDg3IDEwLjg0MyAxMi40MjMgMTYuNTE5IDEyLjc1NCAyMi42OTUgQzEyLjk2NyAyNS41NTUgMTMuMzYzIDI4LjIxIDE0IDMxIEMxNC42NiAzMSAxNS4zMiAzMSAxNiAzMSBDMTUuODg2IDMyLjY0NyAxNS43NTkgMzQuMjkyIDE1LjYyNSAzNS45MzggQzE1LjU1NSAzNi44NTQgMTUuNDg2IDM3Ljc3MSAxNS40MTQgMzguNzE1IEMxNS4yNzcgMzkuNDY5IDE1LjE0MSA0MC4yMjMgMTUgNDEgQzE0LjY3IDQxLjE2NSAxNC42NyA0MS4xNjUgMTMgNDIgQzEzLjA0NiA0Mi42MDYgMTMuMDkzIDQzLjIxMiAxMy4xNDEgNDMuODM2IEMxMy40MzggNTAuNzQxIDExLjk1OSA1NS43OTIgOSA2MiBDOS41NzQgNjEuODU2IDEwLjE0NyA2MS43MTEgMTAuNzM4IDYxLjU2MiBDMjAuMTI3IDU5LjUxMSAyOS40NDggNTkuODIyIDM5IDYwIEMzOSA2MC4zMyAzOSA2MC42NiAzOSA2MSBDMzcuODUxIDYxLjAyNiAzNi43MDMgNjEuMDUyIDM1LjUyIDYxLjA3OCBDMjQuNjAxIDYxLjQzNSAxNS40ODYgNjIuODk5IDUuMzEyIDY3LjExMyBDMi42OCA2OC4xMjMgMC43OTYgNjguMzAyIC0yIDY4IEMtNCA2NiAtNCA2NiAtNC41NjIgNjIuMzc1IEMtNC41MTIgNTguNDAyIC0zLjI1NiA1Ni44NDEgLTAuNSA1NC4wNjIgQzIuNDI5IDUxLjA3NSAzLjUxNSA0OS4zNSAzLjU2MiA0NS4xMjUgQzMuMzkyIDQxLjk2MSAzLjMxMiA0MS4zMTIgMSAzOSBDMS41NDMgMzIuOTEzIDEuNTQzIDMyLjkxMyAzIDMwIEMzLjE2OCAyOC4wMTIgMy4xNjggMjguMDEyIDMuMTg4IDI1LjY4OCBDMy4xOTUgMjUuMzA4IDMuMTk1IDI1LjMwOCAzLjIzIDIzLjM4NyBDMyAyMSAzIDIxIDEuOTkyIDE4LjU4NiBDMC44MTcgMTUuNTIzIDAuODM0IDEzLjIwNSAwLjkzOCA5LjkzOCBDMS4wNCA2LjQwMyAxLjA0OSAzLjM5MiAwIDAgWiAiIGZpbGw9IiNCQzY0NkMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ1NCw1NzYpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjEwMyAtMC4wMTIgMi4yMDcgLTAuMDI0IDMuMzQ0IC0wLjAzNyBDMTQuMTU5IC0wLjA1NiAyNC4xOTQgMS41OTUgMzQuNSA0LjgxMiBDMzQuODc4IDQuOTI3IDM0Ljg3OCA0LjkyNyAzNi43OTMgNS41MDggQzM4LjYxNCA2LjA2MSA0MC40MzIgNi42MjMgNDIuMjUgNy4xODggQzQyLjI1IDcuODQ3IDQyLjI1IDguNTA4IDQyLjI1IDkuMTg4IEM0Mi43NzcgOS4yOTMgNDMuMzA0IDkuMzk5IDQzLjg0OCA5LjUwOCBDNTUuNTI1IDEyLjgxMiA2NC41MjMgMjAuMTMgNzMuMjUgMjguMTg4IEM3NC4wMTIgMjguODQ1IDc0Ljc3NCAyOS41MDIgNzUuNTU5IDMwLjE4IEM4MS43NDIgMzUuNzk3IDg1LjUyNCA0Mi44MjUgODkuMjUgNTAuMTg4IEM4OS43NDggNTEuMTY4IDkwLjI0NSA1Mi4xNDkgOTAuNzU4IDUzLjE2IEM5Ni41NjMgNjUuNzk2IDk3LjgzOCA3OS40MzYgOTcuMjUgOTMuMTg4IEM5Ni41OSA5My4xODggOTUuOTMgOTMuMTg4IDk1LjI1IDkzLjE4OCBDOTQuOTIgODcuOTA3IDk0LjU5IDgyLjYyNyA5NC4yNSA3Ny4xODggQzkzLjI2IDc2Ljg1OCA5Mi4yNyA3Ni41MjggOTEuMjUgNzYuMTg4IEM5MC40NTkgNzMuODMgODkuODUyIDcxLjYwMyA4OS4zMTIgNjkuMTg4IEM4Ny44NTEgNjMuMTU4IDg1Ljk5NyA1Ny43OCA4My4yNSA1Mi4xODggQzgzLjkxIDUyLjE4OCA4NC41NyA1Mi4xODggODUuMjUgNTIuMTg4IEM4NS45MSA1Mi44NDcgODYuNTcgNTMuNTA3IDg3LjI1IDU0LjE4OCBDNzMuODU5IDMxLjk4NiA3My44NTkgMzEuOTg2IDY0LjI1IDI3LjE4OCBDNjIuMjg0IDI1Ljc0NyA2MC4zNDcgMjQuMjY2IDU4LjQzOCAyMi43NSBDNTQuMTQgMTkuNDUyIDUwLjE3IDE2LjkxMiA0NS4wOSAxNS4wMzkgQzQyLjk4NiAxNC4wNjUgNDEuODU5IDEyLjgzOSA0MC4yNSAxMS4xODggQzI4LjIxOSAzLjU3MyAxMS45NDcgNC44MzIgLTEuNzUgNS4xODggQy0yLjY5MSA1LjIwNyAtMy42MzEgNS4yMjYgLTQuNjAxIDUuMjQ2IEMtMjUuNDgyIDUuNzExIC0yNS40ODIgNS43MTEgLTM0LjY0MSA4LjY2NCBDLTM2Ljc1IDkuMTg4IC0zNi43NSA5LjE4OCAtMzkuNzUgOC4xODggQy0zOC43NSA2LjE4OCAtMzguNzUgNi4xODggLTM0Ljk5NiA0LjkzNCBDLTMzLjM5NiA0LjQ4OSAtMzEuNzkzIDQuMDUzIC0zMC4xODggMy42MjUgQy0yOS40MDEgMy40MDQgLTI4LjYxNCAzLjE4MyAtMjcuODAzIDIuOTU1IEMtMTguNDgyIDAuNDEyIC05LjYyMyAwLjAwNiAwIDAgWiAiIGZpbGw9IiNCRjZBNzUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg0Ni43NSw1Mi44MTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC44MjEgLTAuMDEyIDEuNjQyIC0wLjAyNCAyLjQ4OCAtMC4wMzcgQzE3LjI1MSAtMC4wNzIgMzEuMDY5IDYuNjgzIDQxLjYzNyAxNi44MjkgQzU0LjcwMSAzMC4wMzIgNTQuNzAxIDMwLjAzMiA1NC44MDUgMzYuNzExIEM1NC43ODcgMzcuODU4IDU0Ljc2OSAzOS4wMDUgNTQuNzUgNDAuMTg4IEM1NS45OTIgNDMuMDIzIDU1Ljk5MiA0My4wMjMgNTcuNjI1IDQ1LjU2MiBDNTguMTU5IDQ2LjQxNiA1OC42OTIgNDcuMjY5IDU5LjI0MiA0OC4xNDggQzYwLjc1IDUwLjE4OCA2MC43NSA1MC4xODggNjIuNzUgNTEuMTg4IEM2Mi44ODUgNTIuMDU4IDYzLjAyMSA1Mi45MjggNjMuMTYgNTMuODI0IEM2My44NDggNTcuNzQ2IDY1LjI5OSA2MC41MDMgNjcuMTg4IDY0IEM3MC43NzcgNzAuODcyIDczLjI2MSA3Ny4yNzMgNzIuNzUgODUuMTg4IEM3MC40ODMgODEuNzg2IDY5LjM5MiA3OC4zNDEgNjguMTI1IDc0LjUgQzY1LjA5MiA2NS42MjggNjEuMTgzIDU3LjQzNCA1Ni43NSA0OS4xODggQzU2LjE5NiA0OC4xMjggNTUuNjQxIDQ3LjA2OCA1NS4wNyA0NS45NzcgQzQ4LjU0IDM0LjA3MiAzOS44NjcgMjQuMDE0IDI4Ljc1IDE2LjE4OCBDMjguMDYyIDE1LjY5NiAyNy4zNzMgMTUuMjA1IDI2LjY2NCAxNC42OTkgQzIxLjk2IDExLjU0OCAxNy4xNjMgOS43NjcgMTEuNzUgOC4xODggQzEwLjc2IDcuODU3IDkuNzcgNy41MjggOC43NSA3LjE4OCBDLTIuNiA2LjA1OCAtMTIuNDM4IDcuMDMgLTIzLjAxNiAxMS4xNDEgQy0yNy41NTQgMTIuNjEgLTMwLjY1MiAxMi4yMzYgLTM1LjI1IDExLjE4OCBDLTM1LjI1IDEwLjUyOCAtMzUuMjUgOS44NjggLTM1LjI1IDkuMTg4IEMtMzEuNjY4IDcuODcyIC0yOC4wODQgNi41NiAtMjQuNSA1LjI1IEMtMjMuNDg0IDQuODc3IC0yMi40NjggNC41MDQgLTIxLjQyMiA0LjExOSBDLTIwLjkzMiAzLjk0IC0yMC45MzIgMy45NCAtMTguNDUzIDMuMDM1IEMtMTcuNTUyIDIuNzA1IC0xNi42NTIgMi4zNzUgLTE1LjcyNCAyLjAzNSBDLTEwLjM1NiAwLjE5NiAtNS42NCAwLjAwNCAwIDAgWiAiIGZpbGw9IiNGOEMzQzUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM2MC4yNSwxMjIuODEyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuODE0IDAuNTExIDEwLjUwNCAxLjY2NiAxNS44MTIgNC4wNjIgQzE2LjUwOCA0LjM3NCAxNy4yMDMgNC42ODYgMTcuOTE5IDUuMDA3IEMzNS40MjkgMTMuMTQyIDQ3LjczIDI2LjY4NSA1NS4zNzkgNDQuMTQ4IEM1OC42OTkgNTMuMzMzIDU4LjM4OSA2Mi4zODMgNTggNzIgQzU3LjAxIDcyLjMzIDU2LjAyIDcyLjY2IDU1IDczIEM1My44MzIgNzUuMjg1IDUzLjgzMiA3NS4yODUgNTIuODEyIDc4LjA2MiBDNTIuNDY4IDc4Ljk4MiA1Mi4xMjQgNzkuOTAxIDUxLjc3IDgwLjg0OCBDNTEuNTE2IDgxLjU1OCA1MS4yNjIgODIuMjY4IDUxIDgzIEM0OC45MzMgNzkuODk5IDQ4Ljc1NSA3OS4yNzEgNDguODA1IDc1Ljc3IEM0OC44MTEgNzQuOTY3IDQ4LjgxOCA3NC4xNjUgNDguODI0IDczLjMzOCBDNDguODQxIDcyLjUwNSA0OC44NTggNzEuNjcxIDQ4Ljg3NSA3MC44MTIgQzQ4Ljg4NCA2OS45NjggNDguODkzIDY5LjEyMyA0OC45MDIgNjguMjUyIEM0OC45MjYgNjYuMTY4IDQ4Ljk2MiA2NC4wODQgNDkgNjIgQzQ4LjM0IDYyLjY2IDQ3LjY4IDYzLjMyIDQ3IDY0IEM0Ni43OTUgNjIuOTAzIDQ2LjU5IDYxLjgwNiA0Ni4zNzkgNjAuNjc2IEM0Ni4xMDcgNTkuMjIxIDQ1LjgzNSA1Ny43NjcgNDUuNTYyIDU2LjMxMiBDNDUuNDI4IDU1LjU5MSA0NS4yOTMgNTQuODcgNDUuMTU0IDU0LjEyNyBDNDQuODkgNTIuNzE0IDQ0LjYyMiA1MS4zMDIgNDQuMzUxIDQ5Ljg5IEM0NC4wNzEgNDguMzggNDMuODM0IDQ2Ljg2MyA0My42MTMgNDUuMzQ0IEM0Mi44MDIgNDIuMjQyIDQxLjMxNCAzOS45MDcgMzkuNjI1IDM3LjE4OCBDMzcuNTU1IDMzLjc2NyAzNS43MjMgMzAuNjQgMzQuNTYyIDI2LjgxMiBDMzEuMjYxIDE3LjE4OSAyMS44NzQgMTAuOTA5IDEzLjE2IDYuNTk0IEM4LjgyNSA0LjU5MiA0LjQzOSAyLjc1NyAwIDEgQzAgMC42NyAwIDAuMzQgMCAwIFogIiBmaWxsPSIjRUVBM0FDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NzAsNjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjE4MSAyLjE4MSAyLjQ2MSAzLjA5NSAzLjE4NCA2LjAwOCBDMy4zODggNi44MjIgMy41OTEgNy42MzYgMy44MDIgOC40NzUgQzQuMDExIDkuMzQ5IDQuMjIxIDEwLjIyNCA0LjQzOCAxMS4xMjUgQzQuNjU3IDEyLjAyMyA0Ljg3NyAxMi45MjEgNS4xMDMgMTMuODQ2IEM3LjAyOCAyMS44NDkgOC42MjggMjkuODg0IDEwIDM4IEMxMC4xNDUgMzguODUxIDEwLjI4OSAzOS43MDIgMTAuNDM4IDQwLjU3OSBDMTEuNCA0Ni4yOTQgMTIuMzIyIDUyLjAxNiAxMy4yMTkgNTcuNzQyIEMxMy41MzggNTkuNzY4IDEzLjg1OCA2MS43OTQgMTQuMTc3IDYzLjgyIEMxNC4zOTQgNjUuMjAxIDE0LjYwOSA2Ni41ODEgMTQuODIzIDY3Ljk2MiBDMTUuMTM3IDY5Ljk5NCAxNS40NTkgNzIuMDI0IDE1Ljc4MSA3NC4wNTUgQzE1Ljk2OCA3NS4yNDYgMTYuMTU0IDc2LjQzNyAxNi4zNDYgNzcuNjY0IEMxNi45ODEgODAuOTA0IDE3Ljg4MiA4My44OTYgMTkgODcgQzE1LjQ4NSA4My43NjMgMTMuNzI2IDgxLjM3OSAxMiA3NyBDMTEuMzU0IDc1LjggMTAuNjg5IDc0LjYwOSAxMC4wMTIgNzMuNDI2IEMwLjUxNCA1Ni43MiAtMy4xNzUgNDAuNjM1IC0zLjE4OCAyMS41IEMtMy4yIDIwLjUxOSAtMy4yMTIgMTkuNTM4IC0zLjIyNSAxOC41MjcgQy0zLjIzNyAxMi4zNzMgLTIuNjI1IDYuOTQ1IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNGOEMyQzMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM2OSwxNjEpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjUwNSAyLjA0MSAyLjI2OCA0LjI3NyAyLjY4OCA3LjM3NSBDLTQuMDE3IDExLjkyIC0xMC44MzcgMTUuNzU3IC0xOC4xMDEgMTkuMzA5IEMtMjMuNTkyIDIxLjk5NSAtMjguOTg3IDI0LjgzMiAtMzQuMzUzIDI3Ljc2MSBDLTQzLjQ4NSAzMi43MDggLTQzLjQ4NSAzMi43MDggLTQ5LjMxMiAzMi4zNzUgQy01MC4xMjUgMzAuMjMgLTUwLjEyNSAzMC4yMyAtNTAuMzEyIDI3LjM3NSBDLTQ4LjcwOCAyNS4xNiAtNDcuMjc3IDIzLjUzNSAtNDUuMzEyIDIxLjY4OCBDLTQ1LjA0NiAyMS40MjkgLTQ1LjA0NiAyMS40MjkgLTQzLjY5NyAyMC4xMTkgQy0zNy41MTQgMTQuMzE4IC0zMC41MTIgOS44MDMgLTIzLjMxMiA1LjM3NSBDLTIyLjg3OCA1LjA5OSAtMjIuODc4IDUuMDk5IC0yMC42OCAzLjcwMyBDLTE0LjQ2MSAwLjIxNCAtNy4wMDUgLTEuODkzIDAgMCBaICIgZmlsbD0iI0ZCQ0VDRSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDM4LjMxMjUsNDIuNjI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMS45NTEgMi40MzQgMy44OTggNC44NyA1LjgyNCA3LjMyNCBDMjkuMTU5IDM2LjkyMSA2My4wNTYgNTcuNjk0IDEwMCA2NiBDOTkuNzk1IDY2LjU5NCA5OS41OSA2Ny4xODkgOTkuMzc5IDY3LjgwMSBDOTcuMjk2IDc0LjIwOCA5Ni4zNyA4MC4yODIgOTYgODcgQzk1LjY3IDg2LjAxIDk1LjM0IDg1LjAyIDk1IDg0IEM5Mi45NTYgODMuMjc2IDkwLjkwNSA4Mi41NyA4OC44MzEgODEuOTM4IEM4My4wOTMgODAuMDM3IDc3LjYyOSA3Ny40MjIgNzIuMTI1IDc0LjkzOCBDNzEuNDgyIDc0LjY0OCA3MC44MzggNzQuMzU5IDcwLjE3NSA3NC4wNjEgQzYwLjk4OCA2OS45MjUgNTIuMDAzIDY1LjUxOCA0My4xMzMgNjAuNzM4IEMtMS42NTYgMzYuNjYzIC0xLjY1NiAzNi42NjMgLTIwIDM0IEMtMTkuMzQgMzMuMDEgLTE4LjY4IDMyLjAyIC0xOCAzMSBDLTE3LjM0IDMxIC0xNi42OCAzMSAtMTYgMzEgQy0xNiAzMC4zNCAtMTYgMjkuNjggLTE2IDI5IEMtMTIuMzU4IDI3Ljc4NiAtMTEuNjY4IDI4LjMzMyAtOC4zMTIgMjkuOTM4IEMtNy41MDQgMzAuMzE4IC02LjY5NiAzMC42OTggLTUuODYzIDMxLjA5IEMtNS4yNDggMzEuMzkgLTQuNjM0IDMxLjY5MSAtNCAzMiBDLTcuMDY5IDMzLjUzNCAtOS43MDEgMzIuNTUgLTEzIDMyIEMtMTAuMDg1IDMzLjE1IC03LjE2OCAzNC4yOTQgLTQuMjUgMzUuNDM4IEMtMy40MjUgMzUuNzYzIC0yLjYgMzYuMDg4IC0xLjc1IDM2LjQyNCBDLTAuOTUxIDM2LjczNiAtMC4xNTIgMzcuMDQ5IDAuNjcyIDM3LjM3MSBDMS40MDUgMzcuNjU5IDIuMTM4IDM3Ljk0NyAyLjg5NCAzOC4yNDQgQzQuOTEzIDM4Ljk2OSA2LjkxMSAzOS41MTkgOSA0MCBDOSA0MC42NiA5IDQxLjMyIDkgNDIgQzkuNjgyIDQyLjA5NyAxMC4zNjQgNDIuMTkzIDExLjA2NyA0Mi4yOTMgQzE0LjYyOCA0My4xNTEgMTcuNjg4IDQ0LjY1NyAyMC45MjYgNDYuMzE2IEMyMS41OTEgNDYuNjUxIDIyLjI1NiA0Ni45ODYgMjIuOTQyIDQ3LjMzMSBDMjUuMDY4IDQ4LjQwMiAyNy4xOSA0OS40ODIgMjkuMzEyIDUwLjU2MiBDMzAuNjk2IDUxLjI2MiAzMi4wNzkgNTEuOTYgMzMuNDYzIDUyLjY1OCBDMzYuMjM4IDU0LjA1OSAzOS4wMTEgNTUuNDYxIDQxLjc4NCA1Ni44NjYgQzQ2LjA3NiA1OS4wMzkgNTAuMzcgNjEuMjEgNTQuNjY4IDYzLjM3MSBDNTUuMzE2IDYzLjY5OSA1NS45NjQgNjQuMDI3IDU2LjYzMiA2NC4zNjUgQzYxLjY0NCA2Ni44OCA2Ni43MzQgNjkuMDc2IDcyIDcxIEM3MiA3MS42NiA3MiA3Mi4zMiA3MiA3MyBDNzMuMjE3IDczLjM5MiA3NC40MzQgNzMuNzg0IDc1LjY4OCA3NC4xODggQzgxLjg3MyA3Ni4yNDMgODcuOTMxIDc4LjYyNyA5NCA4MSBDOTQuMzMgODAuMzQgOTQuNjYgNzkuNjggOTUgNzkgQzk0LjUxNSA3OC45MzggOTQuNTE1IDc4LjkzOCA5Mi4wNjIgNzguNjI1IEM5MS4wNTIgNzguNDE5IDkwLjA0MSA3OC4yMTIgODkgNzggQzg4LjY3IDc3LjM0IDg4LjM0IDc2LjY4IDg4IDc2IEM4OC45OSA3NS42NyA4OS45OCA3NS4zNCA5MSA3NSBDODMuNDEgNzEuNyA3NS44MiA2OC40IDY4IDY1IEM3My40NjUgNjMuMTc4IDc4LjMwNSA2NC4xOTkgODMuNDM4IDY2LjYyNSBDODcuNTQ1IDY4LjIxIDg5Ljc0MiA2Ny43NjEgOTQgNjcgQzkzLjM1NyA2Ni44IDkyLjcxNCA2Ni41OTkgOTIuMDUxIDY2LjM5MyBDNzkuNTIyIDYyLjQ1MiA2Ny40MDggNTguNDA2IDU1Ljg4OSA1Mi4wNDMgQzUzLjkgNTAuOTQ1IDUxLjg5NiA0OS44NzkgNDkuODkxIDQ4LjgxMiBDNDIuMzA0IDQ0LjcyMyAzNS4zNDQgNDAuMzA3IDI4LjU0NyAzNC45ODggQzI2LjQ3MSAzMy4zNjggMjQuMzgxIDMxLjg4OSAyMi4xODggMzAuNDM4IEMxOC45MTcgMjguMTIgMTYuNDY0IDI1LjMxNyAxMy45MDIgMjIuMjUgQzExLjAzIDE4Ljg1MyA3Ljk2MiAxNS42MzggNC45MTggMTIuMzk1IEMxLjg2OCA4LjU4NyAwLjgxNCA0Ljc1IDAgMCBaICIgZmlsbD0iI0UyQzRDNiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjQ5LDE3OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTQ5IDAuMTY1IDEuODk4IDAuMzMgMi44NzUgMC41IEM3LjE4NSAxLjE5IDExLjI4OSAwLjc5NiAxNS42MjUgMC41IEMxNi4zMzEgMC40NTIgMTcuMDM4IDAuNDA1IDE3Ljc2NiAwLjM1NSBDMTkuNTEgMC4yMzggMjEuMjU1IDAuMTE5IDIzIDAgQzIyLjM0IDEuMzIgMjEuNjggMi42NCAyMSA0IEMyMS42NDEgMy44NjcgMjIuMjgxIDMuNzM0IDIyLjk0MSAzLjU5OCBDMjcuOTUgMi41NzUgMzIuOTMxIDEuNjYxIDM4IDEgQzM0LjkyOSA0LjQxNyAzMS4xNTQgNi4yODggMjcuMTggOC41IEMyNSAxMCAyNSAxMCAyNCAxMyBDMjQuNzE1IDEyLjc4MyAyNS40MzEgMTIuNTY3IDI2LjE2OCAxMi4zNDQgQzM0LjQ1OSAxMC4wMjcgNDMuNjE2IDguMjA1IDUyIDExIEM1MiAxMyA1MiAxMyA1MC4zNTUgMTQuNjU2IEM0OS45OTggMTQuOTYgNDkuOTk4IDE0Ljk2IDQ4LjE4OCAxNi41IEM0Ny40OCAxNy4xMDggNDYuNzcyIDE3LjcxNyA0Ni4wNDMgMTguMzQ0IEM0NCAyMCA0NCAyMCA0MSAyMiBDNDEgMjEuMDEgNDEgMjAuMDIgNDEgMTkgQzM4LjM2IDE4LjY3IDM1LjcyIDE4LjM0IDMzIDE4IEMzMi44MzUgMTcuMzQgMzIuODM1IDE3LjM0IDMyIDE0IEMzMS4zNjEgMTQuMDkzIDMxLjM2MSAxNC4wOTMgMjguMTI1IDE0LjU2MiBDMjQuMjUgMTUuMTI1IDI0LjI1IDE1LjEyNSAyMiAxNCBDMjIgMTIuNjggMjIgMTEuMzYgMjIgMTAgQzIxLjcxNiAxMC4wMTIgMjEuNzE2IDEwLjAxMiAyMC4yNzcgMTAuMDcgQzE2LjQ5NiAxMC4xNTkgMTMuNDUyIDEwLjE0MiA5LjgxMiA5IEMtMi4zMTcgNS44MTggLTE0Ljg4MSA4LjExMSAtMjUuNzUgMTQgQy0zMC41NzMgMTYuNTc5IC0zNC44NTUgMTcuNzI5IC00MC4xODggMTguNTYyIEMtNTAuNzE0IDIwLjIyNyAtNTguMTAzIDI0LjcwNiAtNjUuMzEyIDMyLjUgQy02Ny43MjIgMzQuNzQxIC02OS40OTYgMzUuODU2IC03Mi4zNzUgMzcuMzEyIEMtNzguNzkzIDQwLjc0NiAtODMuMzM0IDQ1LjUyMiAtODUuOTM4IDUyLjM3NSBDLTg5LjQxIDY0LjkyOSAtODUuMDI2IDc1LjA3OCAtNzguOTYxIDg2LjAzMSBDLTc1LjAwNyA5Mi4wMTcgLTY5Ljk1MSA5NS4yNjIgLTYzIDk3IEMtNjMgOTcuMzMgLTYzIDk3LjY2IC02MyA5OCBDLTY5LjAzMyA5Ny44OTIgLTcyLjUwMiA5Ni43NDMgLTc2LjkwNiA5Mi41NzQgQy04NS41ODggODEuOSAtODkuOTY2IDcwLjc3NSAtODkuMjE4IDU3LjA2IEMtODguNDY5IDQ5Ljk3NyAtODUuNDMzIDQzLjg5MyAtODAuMjUgMzkuMDYyIEMtNzYuNzkzIDM2LjM1OSAtNzMuMDkyIDM0LjM4NyAtNjkuMjA3IDMyLjM3NSBDLTY2Ljc3MiAzMC44NTggLTY1LjEyMSAyOS4xNzYgLTYzLjE4OCAyNy4wNjIgQy01NS44OCAxOS40NTQgLTQ3LjI1OSAxNi43ODYgLTM3LjA4IDE1LjI1NSBDLTMwLjcxIDE0LjE5MyAtMjUuNzYzIDExLjYyMiAtMjAuMTE3IDguNTgyIEMtMTYuMTE1IDYuNTUxIC0xMi40MjYgNS41NTcgLTggNSBDLTcuNTggNC45NDYgLTcuNTggNC45NDYgLTUuNDUzIDQuNjcyIEMtMy4zMDUgNC40MTggLTEuMTUzIDQuMjA1IDEgNCBDMC44MzUgMy4zNCAwLjgzNSAzLjM0IDAgMCBaICIgZmlsbD0iI0EzNEY1RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODM0LDE5OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC45OSAxLjMyIDEuOTggMiAzIEMtMi40MyAxMy4wMzcgLTguMzY4IDIxLjMzNSAtMTUgMzAgQy0xNi41ODMgMzIuMTA2IC0xOC4xNjEgMzQuMjE0IC0xOS43MzggMzYuMzI0IEMtMjAuNTc4IDM3LjQ0IC0yMS40MyAzOC41NDcgLTIyLjI5MyAzOS42NDUgQy0yNS42MSA0NC4wMDIgLTI3LjY2NSA0OC41NjEgLTI5LjY5MSA1My42NDUgQy0zMS4xOSA1Ni4zNDMgLTMyLjIwNSA1Ni44NjMgLTM1IDU4IEMtMzcuMTUzIDYwLjQ4NCAtMzguNTYyIDYzLjA2MyAtNDAgNjYgQy00MC41MTcgNTEuNjM3IC0zOC4zNDggNDAuNDEzIC0zMC4xODggMjguMzEyIEMtMjcuNjIgMjUuNTk5IC0yNC44NjkgMjMuMTk1IC0yMi4wMjMgMjAuNzc3IEMtMjAuMTU3IDE5LjEzNyAtMTguNDU1IDE3LjQzIC0xNi43NSAxNS42MjUgQy0xNC4xMDMgMTMuMDk4IC0xMy4zNjYgMTIuNjE5IC0xMCAxMiBDLTEwIDEyLjY2IC0xMCAxMy4zMiAtMTAgMTQgQy02LjI4NyAxMC44MzcgLTQuMjk2IDcuMTcyIC0yLjA1MSAyLjkyNiBDLTEgMSAtMSAxIDAgMCBaICIgZmlsbD0iI0VDOTlBNCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTM5LDE4MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjc0NiA3Ljg2NSAtMS41ODUgMTIuNTc0IC02IDE5IEMtNi40NjcgMTkuNzM3IC02LjkzMyAyMC40NzUgLTcuNDE0IDIxLjIzNCBDLTExLjk3OCAyOC4wMTYgLTE3Ljg0NiAzMS4xMjMgLTI1LjU2MiAzMy40MzggQy0yOS44MzUgMzQuNzMzIC0zMi43MTMgMzYuODk2IC0zNi4xODQgMzkuNjQxIEMtNDAuMzY2IDQyLjc3MSAtNDQuNTEgNDMuMDY0IC00OS41NjIgNDMuMzc1IEMtNTQuMjExIDQzLjY3MyAtNTguMDUgNDQuNTc0IC02Mi40MzggNDYuMTI1IEMtNzIuMDcxIDQ5LjMwNSAtNzkuODc4IDQ3LjkzMiAtODkgNDQgQy05MS40NTMgNDMuNjY4IC05My45MTMgNDMuMzgxIC05Ni4zNzUgNDMuMTI1IEMtMTA2LjE4IDQxLjkzNyAtMTExLjgyIDM4LjMzNyAtMTE4Ljk0OSAzMS43NjYgQy0xMjEuNzc0IDI5LjMzNCAtMTI0Ljg0OCAyNy40MDUgLTEyOC4wMiAyNS40NTcgQy0xMzAuMjI3IDIzLjgzMyAtMTMxLjYxNiAyMi4zNjcgLTEzMyAyMCBDLTEzMi42NyAxOS4wMSAtMTMyLjM0IDE4LjAyIC0xMzIgMTcgQy0xMzEuNTQxIDE3LjU2NiAtMTMxLjA4MiAxOC4xMzIgLTEzMC42MDkgMTguNzE1IEMtMTI5Ljk5NiAxOS40NDggLTEyOS4zODIgMjAuMTgyIC0xMjguNzUgMjAuOTM4IEMtMTI4LjE0NyAyMS42NjggLTEyNy41NDMgMjIuMzk5IC0xMjYuOTIyIDIzLjE1MiBDLTEyNC44OTMgMjUuMTAzIC0xMjMuNzQ2IDI1LjYxNyAtMTIxIDI2IEMtMTIwLjY3IDI1LjM0IC0xMjAuMzQgMjQuNjggLTEyMCAyNCBDLTExNS4xNjIgMjQuNDE1IC0xMTMuMTQ0IDI2LjQyIC0xMTAgMzAgQy0xMDkuNjcgMzAuNjYgLTEwOS4zNCAzMS4zMiAtMTA5IDMyIEMtMTEwLjMyIDMxLjY3IC0xMTEuNjQgMzEuMzQgLTExMyAzMSBDLTExMyAzMC4zNCAtMTEzIDI5LjY4IC0xMTMgMjkgQy0xMTQuMzIgMjguNjcgLTExNS42NCAyOC4zNCAtMTE3IDI4IEMtMTE0LjY0NyAzMy4xNDcgLTExMC45MjEgMzUuNTQ0IC0xMDYgMzggQy0xMDQuNjc4IDM4LjM3NiAtMTAzLjM0NiAzOC43MjMgLTEwMiAzOSBDLTEwMi42NiAzNy42OCAtMTAzLjMyIDM2LjM2IC0xMDQgMzUgQy0xMDMuNzQgMzUuMDgyIC0xMDMuNzQgMzUuMDgyIC0xMDIuNDIyIDM1LjQ5NiBDLTk5LjMyNCAzNi4xNDEgLTk2LjQxMiAzNi4wOTQgLTkzLjI1IDM2LjA2MiBDLTkyLjA4IDM2LjA1MyAtOTAuOTA5IDM2LjA0NCAtODkuNzAzIDM2LjAzNSBDLTg5LjI1NyAzNi4wMjkgLTg5LjI1NyAzNi4wMjkgLTg3IDM2IEMtODYuODM1IDM1LjY3IC04Ni44MzUgMzUuNjcgLTg2IDM0IEMtODYuOTkgMzQgLTg3Ljk4IDM0IC04OSAzNCBDLTg5LjIyNyAzMy4yMzcgLTg5LjQ1NCAzMi40NzQgLTg5LjY4OCAzMS42ODggQy05MS4yNyAyOC40NDcgLTkyLjg2OCAyNy42NDggLTk2IDI2IEMtOTYgMjUuNjcgLTk2IDI1LjM0IC05NiAyNSBDLTkzLjgxMiAyNC42MjUgLTkzLjgxMiAyNC42MjUgLTkxIDI1IEMtODguMzc1IDI3Ljg3NSAtODguMzc1IDI3Ljg3NSAtODYgMzEgQy04NS4wMSAzMS42NiAtODQuMDIgMzIuMzIgLTgzIDMzIEMtODMuMzMgMzUuOTcgLTgzLjY2IDM4Ljk0IC04NCA0MiBDLTc5Ljc5MyA0NC4xMDMgLTc2LjgwNiA0NC4zNDcgLTcyLjI1IDQ0LjMxMiBDLTcxLjg4OSA0NC4zMTEgLTcxLjg4OSA0NC4zMTEgLTcwLjA2MSA0NC4zMDYgQy02NS41MjIgNDQuMjIxIC02Mi4xMDMgNDMuNjYgLTU4LjA1MSA0MS43MTkgQy01NS4yMDQgNDAuNzIxIC01Mi41MDcgNDAuNyAtNDkuNSA0MC41NjIgQy00My43NTQgNDAuMjM2IC0zOS44IDM5LjEyNSAtMzUgMzYgQy0zNC4xNzUgMzUuNTI2IC0zMy4zNSAzNS4wNTEgLTMyLjUgMzQuNTYyIEMtMzEgMzMgLTMxIDMzIC0zMSAzMC42ODggQy0zMSAyNi44ODggLTI5LjE2MiAyNS4wNTMgLTI3IDIyIEMtMjYuMjg0IDIwLjM1NCAtMjUuNTk3IDE4LjY5MyAtMjUgMTcgQy0yNC42NyAxNy4zMyAtMjQuNjcgMTcuMzMgLTIzIDE5IEMtMjEuMzUgMTcuMDIgLTE5LjcgMTUuMDQgLTE4IDEzIEMtMTcuNjcgMTMuMTY1IC0xNy42NyAxMy4xNjUgLTE2IDE0IEMtMTYuMzMgMTQuOTkgLTE2LjY2IDE1Ljk4IC0xNyAxNyBDLTE2LjAxIDE2LjY3IC0xNS4wMiAxNi4zNCAtMTQgMTYgQy0xNS41NjEgMTkuODMxIC0xOC4xMDggMjIuMTA4IC0yMSAyNSBDLTIxLjE2NSAyNS40OTUgLTIxLjE2NSAyNS40OTUgLTIyIDI4IEMtMjIuNjYgMjguMzMgLTIzLjMyIDI4LjY2IC0yNCAyOSBDLTE4LjU2NSAyOC44NjQgLTE1LjcwOCAyNi42NDkgLTExLjg4NyAyMy4wOSBDLTguODYxIDE5LjczOCAtNi45NDYgMTYuMDQ2IC01IDEyIEMtNC44MDkgMTEuNjM1IC00LjgwOSAxMS42MzUgLTMuODQ0IDkuNzg5IEMtMi4xNSA2LjUzNCAtMC43OTUgMy41OTkgMCAwIFogIiBmaWxsPSIjRDA5RjlFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMjksMjYzKSIvPg0KPHBhdGggZD0iTTAgMCBDNy4yNjcgMS44NjEgMTMuOTg1IDUuNzczIDIwLjM3OSA5LjYwOSBDMjAuMzc5IDEwLjI2OSAyMC4zNzkgMTAuOTI5IDIwLjM3OSAxMS42MDkgQzIwLjk1MyAxMS44NTkgMjEuNTI2IDEyLjExIDIyLjExNyAxMi4zNjcgQzI0LjY5NCAxMy43ODIgMjYuNDg0IDE1LjQxNCAyOC41NjYgMTcuNDg0IEMyOS4yNjEgMTguMTYyIDI5Ljk1NiAxOC44NCAzMC42NzIgMTkuNTM5IEMzMi40MDQgMjEuNjQgMzIuOTc5IDIyLjk1IDMzLjM3OSAyNS42MDkgQzM0LjAzOSAyNS42MDkgMzQuNjk5IDI1LjYwOSAzNS4zNzkgMjUuNjA5IEMzNi45NjUgMjcuODA1IDM2Ljk2NSAyNy44MDUgMzguNzU0IDMwLjczNCBDNDAuNzA5IDMzLjkyMSA0Mi42NTcgMzcuMDQxIDQ0Ljg3OSA0MC4wNDcgQzQ2LjM3OSA0Mi42MDkgNDYuMzc5IDQyLjYwOSA0Ni4wNjYgNDQuNjcyIEM0NS44NCA0NS4zMTEgNDUuNjEzIDQ1Ljk1MSA0NS4zNzkgNDYuNjA5IEM0NS44MTYgNDkuMzU5IDQ1LjgxNiA0OS4zNTkgNDYuMzc5IDUxLjYwOSBDNDYuODc0IDUxLjc3NCA0Ni44NzQgNTEuNzc0IDQ5LjM3OSA1Mi42MDkgQzUwLjAwNCA1NC40NjUgNTAuMDA0IDU0LjQ2NSA1MC4zNzkgNTYuNzk3IEM1MS4wNDYgNjAuODc1IDUyLjUzIDYzLjkyMSA1NC4zNzkgNjcuNjA5IEM1NS4zOTkgNzAuMzA4IDU2LjI3MSA3My4wNDMgNTcuMTI5IDc1Ljc5NyBDNTcuMjQ2IDc2LjE1MiA1Ny4yNDYgNzYuMTUyIDU3LjgzNiA3Ny45NTEgQzU5LjUgODMuMjQ3IDU5LjUgODMuMjQ3IDU4LjM3OSA4Ni42MDkgQzU4LjE1MyA4NS45NzEgNTcuOTI4IDg1LjMzMyA1Ny42OTYgODQuNjc2IEM0Ny4zNTkgNTUuNjcyIDMzLjA2NCAyMi42NDIgMy42MjkgOC42NzIgQy04LjM1MSAzLjAyNyAtMjMuNTM1IDIuNTY2IC0zNi4xMjEgNi42NzIgQy0zNy4xMjEgNy4wNTUgLTM4LjEyMiA3LjQzOCAtMzkuMTUyIDcuODMyIEMtNDEuNjIxIDguNjA5IC00MS42MjEgOC42MDkgLTQ0LjYyMSA3LjYwOSBDLTM0LjI4MiAzLjA3OCAtMjUuMyAxLjI5NCAtMTQuMDY2IDEuNjgzIEMtOC42NDIgMS44MjMgLTUuNDM5IC0wLjg0MSAwIDAgWiAiIGZpbGw9IiNCODYzNkMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM3OS42MjEwOTM3NSwxMTkuMzkwNjI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuNjcgNS45NCAwLjM0IDExLjg4IDAgMTggQzQgMTUgNCAxNSA2IDEyIEM2LjIwNCAyMC40MTcgNS41NzIgMjguNDczIDQuNSAzNi44MTIgQzMuMDM2IDQ4LjkzIDIuNzY1IDYwLjc3NCAzLjExMSA3Mi45NTggQzMuMTI0IDczLjU3OCAzLjEyNCA3My41NzggMy4xODggNzYuNzE1IEMzLjIyMiA3Ny44MDkgMy4yNTcgNzguOTA0IDMuMjkzIDgwLjAzMSBDMi45NTYgODMuNDUxIDIuMDM1IDg1LjI1OSAwIDg4IEMtMi4xODggODkuMzEyIC0yLjE4OCA4OS4zMTIgLTQgOTAgQy00LjMzIDg5LjAxIC00LjY2IDg4LjAyIC01IDg3IEMtNC4zNCA4Ni4wMSAtMy42OCA4NS4wMiAtMyA4NCBDLTIuNTc5IDc5LjMzNiAtMy41NzUgNzUuNzMxIC01IDcxLjMxMiBDLTcuNzAyIDYyLjI3NCAtNy4zNjIgNTMuMzQ0IC03IDQ0IEMtNS4zNSA0NC4zMyAtMy43IDQ0LjY2IC0yIDQ1IEMtMi4wMTIgNDMuOTMzIC0yLjAyMyA0Mi44NjUgLTIuMDM1IDQxLjc2NiBDLTIuMDk4IDMzLjI2OCAtMS45ODEgMjQuODAxIC0xLjU2MiAxNi4zMTIgQy0xLjUyMyAxNS40ODggLTEuNDg0IDE0LjY2NCAtMS40NDQgMTMuODE1IEMtMS4xOTYgOS4xNTYgLTAuNzM0IDQuNjA4IDAgMCBaICIgZmlsbD0iI0U5QTRBNiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTI2LDU1NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMTY1IDAuNDk1IDAuMTY1IDAuNDk1IDEgMyBDMS42MjYgMi45NzcgMi4yNTMgMi45NTQgMi44OTggMi45MyBDMy43MTYgMi45MTIgNC41MzMgMi44OTQgNS4zNzUgMi44NzUgQzYuMTg3IDIuODUyIDYuOTk5IDIuODI5IDcuODM2IDIuODA1IEMxMCAzIDEwIDMgMTIgNSBDMTQuODE1IDYuNDA3IDE2LjU2OSA1LjY2NyAxOS42MjUgNS4wNjIgQzIwLjEyNiA0Ljk2NSAyMC4xMjYgNC45NjUgMjIuNjY0IDQuNDczIEMyMy40MzUgNC4zMTcgMjQuMjA2IDQuMTYxIDI1IDQgQzIwLjkwMSAxMC4yMTkgMTYuMDgxIDEyLjA2MiA5IDE0IEM4LjM0IDE0IDcuNjggMTQgNyAxNCBDNyAxNC42NiA3IDE1LjMyIDcgMTYgQzYuMjc2IDE2LjEyMSA1LjU1MSAxNi4yNDIgNC44MDUgMTYuMzY3IEMtMy4zNTkgMTcuNzgyIC0zLjM1OSAxNy43ODIgLTcuMzEyIDE5LjEyNSBDLTEwLjMzNCAyMC4xMDkgLTEyLjg0MyAyMC4xNSAtMTYgMjAgQy0xNS44NzkgMTguMjM0IC0xNS44NzkgMTguMjM0IC0xNSAxNiBDLTEyLjI3NyAxNC4wNzggLTEyLjI3NyAxNC4wNzggLTguOTM4IDEyLjI1IEMtOC4zODUgMTEuOTQzIC04LjM4NSAxMS45NDMgLTUuNTkgMTAuMzkxIEMtNC43MzUgOS45MzIgLTMuODgxIDkuNDczIC0zIDkgQy0zLjU2OCA5LjE0NCAtNC4xMzcgOS4yODkgLTQuNzIzIDkuNDM4IEMtOS42MjMgMTAuNjE1IC0xMy45NjUgMTEuMjE0IC0xOSAxMSBDLTE5IDEwLjAxIC0xOSA5LjAyIC0xOSA4IEMtMTkuNDUyIDguMDM2IC0xOS40NTIgOC4wMzYgLTIxLjczOCA4LjIxOSBDLTIyLjMyOCA4LjI2NSAtMjIuMzI4IDguMjY1IC0yNS4zMTIgOC41IEMtMjYuNDg0IDguNTkzIC0yNy42NTYgOC42ODYgLTI4Ljg2MyA4Ljc4MSBDLTMzLjA0MyA5LjA3MyAtMzUuMzQ0IDkuMDE3IC0zOSA3IEMtMzguMzQgNi4wMSAtMzcuNjggNS4wMiAtMzcgNCBDLTM3IDQuNjYgLTM3IDUuMzIgLTM3IDYgQy0zNS4wMiA1LjY3IC0zMy4wNCA1LjM0IC0zMSA1IEMtMzIuMzIgNC4zNCAtMzMuNjQgMy42OCAtMzUgMyBDLTMxLjgxMiAxLjQwNiAtMjguMzcxIDEuODk4IC0yNC44NzUgMS45MzggQy0yNC4xMjEgMS45NDIgLTIzLjM2NyAxLjk0NyAtMjIuNTkgMS45NTEgQy0yMC43MjcgMS45NjMgLTE4Ljg2MyAxLjk4MSAtMTcgMiBDLTE3IDIuOTkgLTE3IDMuOTggLTE3IDUgQy0xNS4zNSA0LjY3IC0xMy43IDQuMzQgLTEyIDQgQy0xMiAzLjAxIC0xMiAyLjAyIC0xMiAxIEMtMTIgMC42NyAtMTIgMC4zNCAtMTIgMCBDLTcuNjY3IC0wLjkyOCAtNC4zMzMgLTAuOTI4IDAgMCBaICIgZmlsbD0iI0VFOURBOCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODc0LDE5MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuNzQxIDIuNDk0IDMuNjM0IDMuNzk2IDUgOCBDNi40NzQgMTAuOTM3IDguMTE2IDEzLjc3NSA5Ljc1IDE2LjYyNSBDMTAuNjU0IDE4LjIzMSAxMS41NTYgMTkuODM4IDEyLjQ1NyAyMS40NDUgQzEyLjg5NCAyMi4yMjQgMTMuMzMgMjMuMDAzIDEzLjc4IDIzLjgwNiBDMjEuMzYgMzcuNDM3IDI0LjQ0NSA0OC41NjggMjUgNjQgQzI1LjY2IDY0IDI2LjMyIDY0IDI3IDY0IEMyNyA2NS45OCAyNyA2Ny45NiAyNyA3MCBDMjcuNjYgNjguNjggMjguMzIgNjcuMzYgMjkgNjYgQzMxIDY4IDMxIDY4IDMxLjIzIDcwLjI3NyBDMzEuMjIzIDcwLjcxNiAzMS4yMjMgNzAuNzE2IDMxLjE4OCA3Mi45MzggQzMxLjE4MSA3My44MTMgMzEuMTc1IDc0LjY4OCAzMS4xNjggNzUuNTkgQzMxIDc4IDMxIDc4IDMwIDgxIEMyOS43NzggODIuODkyIDI5LjU5NCA4NC43ODkgMjkuNDM4IDg2LjY4OCBDMjkuMzU0IDg3LjY4MSAyOS4yNyA4OC42NzUgMjkuMTg0IDg5LjY5OSBDMjkuMTIzIDkwLjQ1OCAyOS4wNjIgOTEuMjE4IDI5IDkyIEMyOS42NiA5Mi4zMyAzMC4zMiA5Mi42NiAzMSA5MyBDMjguNjg3IDk1LjA2MiAyOC42ODcgOTUuMDYyIDI2IDk3IEMyMiA5NS42NjcgMjEuMTYyIDkzLjUwNCAxOSA5MCBDMTguNjcgOTAuMzMgMTguNjcgOTAuMzMgMTcgOTIgQzE2LjAxIDkyIDE1LjAyIDkyIDE0IDkyIEMxMi4wNyA4Ni43NSAxNC4zMjUgODIuNzg2IDE2LjM3NSA3Ny45MzggQzE3LjAzMSA3Ni4zNDMgMTcuNjg0IDc0Ljc0OCAxOC4zMzYgNzMuMTUyIEMxOC42MyA3Mi40NTEgMTguOTI1IDcxLjc1IDE5LjIyOCA3MS4wMjcgQzIzLjU4NSA1OS41ODYgMjEuNTkyIDQ1Ljg0NiAxNi44ODYgMzQuODk5IEMxNC4zMTQgMjkuMzg3IDExLjIzMiAyNC4xNTYgOC4xMzQgMTguOTI3IEM2LjM1IDE1Ljg5NSA0LjYzNiAxMi44MzEgMi45MzggOS43NSBDMi42NTMgOS4yNDIgMi42NTMgOS4yNDIgMS4yMTUgNi42NzIgQzAgNCAwIDQgMCAwIFogIiBmaWxsPSIjRTA5MjlDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNywxODcpIi8+DQo8cGF0aCBkPSJNMCAwIEMyIDIgMiAyIDIuMTg4IDQuMzM2IEMwLjMzMSAzNC40MjkgLTE2LjM2NSA2My44NiAtMzMuNDk1IDg3Ljg3IEMtMzYuMzg0IDkxLjk1OSAtMzkuMTg0IDk2LjExIC00MiAxMDAuMjUgQy00My4wODIgMTAxLjgzOSAtNDQuMTY2IDEwMy40MjggLTQ1LjI1IDEwNS4wMTYgQy00NS43MDkgMTA1LjY4OSAtNDYuMTY4IDEwNi4zNjIgLTQ2LjY0MSAxMDcuMDU2IEMtNDYuODY1IDEwNy4zNzYgLTQ2Ljg2NSAxMDcuMzc2IC00OCAxMDkgQy00OC41MSAxMDkuNzQyIC00OS4wMjEgMTEwLjQ4NCAtNDkuNTQ3IDExMS4yNDkgQy01MC4wMjYgMTExLjgyNyAtNTAuNTA2IDExMi40MDUgLTUxIDExMyBDLTUxLjY2IDExMyAtNTIuMzIgMTEzIC01MyAxMTMgQy01MS4yNSAxMDcuMjUgLTUxLjI1IDEwNy4yNSAtNDkgMTA1IEMtNDguNzExIDEwMy45MDcgLTQ4LjQyMyAxMDIuODE0IC00OC4xMjUgMTAxLjY4OCBDLTQ2Ljk1NyA5Ny44NTggLTQ1LjYzMyA5NS45NTIgLTQzIDkzIEMtNDIuNzMyIDkyLjYxOCAtNDIuNzMyIDkyLjYxOCAtNDEuMzc1IDkwLjY4OCBDLTQwLjkyMSA5MC4xMzEgLTQwLjQ2NyA4OS41NzQgLTQwIDg5IEMtMzkuMzQgODkgLTM4LjY4IDg5IC0zOCA4OSBDLTM4IDg4LjM0IC0zOCA4Ny42OCAtMzggODcgQy0zNy4zNCA4NyAtMzYuNjggODcgLTM2IDg3IEMtMzUuNzM3IDg2LjExNyAtMzUuNDc0IDg1LjIzNCAtMzUuMjAzIDg0LjMyNCBDLTM0LjAyNiA4MS4wNzEgLTMyLjY1NyA3OC42ODUgLTMwLjc1IDc1LjgxMiBDLTE2Ljk2OCA1NC4xMzIgLTYuMjI2IDMxLjE4NCAtMi41NjIgNS42MzcgQy0yIDMgLTIgMyAwIDAgWiAiIGZpbGw9IiNFNUE1QTkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYyMSwyMDgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS42MzYgMjAuNDA2IDEuNzE0IDQxLjM2NCAtMTEuNzUgNTcuODc1IEMtMTUuODk0IDYyLjI4NSAtMjAuNjY2IDY1LjIxMyAtMjYgNjggQy0yNS41OTIgNjMuNjEzIC0yMi42NTUgNjEuNTUzIC0xOS41IDU4Ljg3NSBDLTE0LjEwOCA1NC4yMTcgLTE0LjEwOCA1NC4yMTcgLTEzIDUyIEMtMTMuNjYgNTEuNjcgLTE0LjMyIDUxLjM0IC0xNSA1MSBDLTEyLjM2IDQ1LjcyIC05LjcyIDQwLjQ0IC03IDM1IEMtNy42NiAzNC42NyAtOC4zMiAzNC4zNCAtOSAzNCBDLTkgMzQuNjYgLTkgMzUuMzIgLTkgMzYgQy05LjQ5NSAzNS44MzUgLTkuNDk1IDM1LjgzNSAtMTIgMzUgQy0xMi4yMDUgMzUuMzU1IC0xMi4yMDUgMzUuMzU1IC0xMy4yNDIgMzcuMTUyIEMtMTMuNzgxIDM4LjA3MSAtMTQuMzIgMzguOTkxIC0xNC44NzUgMzkuOTM4IEMtMTUuNDA5IDQwLjg1NCAtMTUuOTQyIDQxLjc3MSAtMTYuNDkyIDQyLjcxNSBDLTE4IDQ1IC0xOCA0NSAtMjAgNDYgQy0xOC42NDkgNDIuNTE3IC0xNy4xMjggMzkuMTczIC0xNS41IDM1LjgxMiBDLTEwLjU4NiAyNC45MTQgLTEwLjQ4NyAxMy43NzEgLTEwIDIgQy03LjkzIDUuMTA2IC03Ljc1OSA1LjY5NyAtNy44NCA5LjE5NSBDLTcuODUxIDkuOTkzIC03Ljg2MiAxMC43OTEgLTcuODczIDExLjYxMyBDLTcuODk0IDEyLjQ0MiAtNy45MTYgMTMuMjcxIC03LjkzOCAxNC4xMjUgQy03Ljk5OSAxNy4wODcgLTguMDIxIDIwLjAzNiAtOCAyMyBDLTcuNjcgMjMuMzMgLTcuMzQgMjMuNjYgLTcgMjQgQy02LjM0IDIyLjUxNSAtNi4zNCAyMi41MTUgLTMgMTUgQy0yLjM0IDE1IC0xLjY4IDE1IC0xIDE1IEMtMC42NyAxMC4wNSAtMC4zNCA1LjEgMCAwIFogIiBmaWxsPSIjRTM5NjlFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MjgsMTIyKSIvPg0KPHBhdGggZD0iTTAgMCBDNC4wNjUgMi4wMzMgNi44OSAzLjk2MiA5IDggQzkuMTA1IDkuOTczIDkuMTA1IDkuOTczIDguOTM4IDEyLjEyNSBDOC40MTQgMjAuNDg4IDE0LjI2IDI4LjQzNyAxOSAzNSBDMTUuNjMzIDMzLjYwNyAxNC4wMTQgMzIuMDIxIDEyIDI5IEMxMS42NyAzMC42NSAxMS4zNCAzMi4zIDExIDM0IEMxMC4wMSAzMi42OCA5LjAyIDMxLjM2IDggMzAgQzggMzMuMzQ4IDguNDMyIDM2LjUzMSA4Ljg3OSAzOS44NDQgQzkgNDIgOSA0MiA4IDQ1IEM3LjM0IDQ1IDYuNjggNDUgNiA0NSBDNS43NTIgNDMuNzQyIDUuNTA1IDQyLjQ4NCA1LjI1IDQxLjE4OCBDNC4zMzcgMzcuNDMgMy4zMTIgMzYuMDk3IDAgMzQgQzAgMzMuMDEgMCAzMi4wMiAwIDMxIEMtMC45OSAzMS4zMyAtMS45OCAzMS42NiAtMyAzMiBDLTMuOTkgMzEuNjcgLTQuOTggMzEuMzQgLTYgMzEgQy04LjY4NyAzMS40MzggLTguNjg3IDMxLjQzOCAtMTEgMzIgQy0xMS4zMyAzMC42OCAtMTEuNjYgMjkuMzYgLTEyIDI4IEMtMTEuMzQgMjguMzMgLTEwLjY4IDI4LjY2IC0xMCAyOSBDLTEwIDI5LjY2IC0xMCAzMC4zMiAtMTAgMzEgQy05LjM0IDMxIC04LjY4IDMxIC04IDMxIEMtOCAyNi4zOCAtOCAyMS43NiAtOCAxNyBDLTYuNjggMTguNjUgLTUuMzYgMjAuMyAtNCAyMiBDLTMuMDEgMjIuNjYgLTIuMDIgMjMuMzIgLTEgMjQgQy0xIDIxLjM2IC0xIDE4LjcyIC0xIDE2IEMtMC4wMSAxNiAwLjk4IDE2IDIgMTYgQzEuMzQgMTAuNzIgMC42OCA1LjQ0IDAgMCBaICIgZmlsbD0iI0I4Njc3NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzIsMjM0KSIvPg0KPHBhdGggZD0iTTAgMCBDMjAuMzE3IC0wLjQ1NCAyMC4zMTcgLTAuNDU0IDI2IDIgQzI5IDUuMzI2IDI5IDUuMzI2IDI5IDggQzI5LjY2IDguNjYgMzAuMzIgOS4zMiAzMSAxMCBDMzEgMTAuOTkgMzEgMTEuOTggMzEgMTMgQzMxLjMyMiAxMi45NzcgMzEuMzIyIDEyLjk3NyAzMi45NDkgMTIuODU5IEM0Mi4wNDggMTIuNDk2IDUxLjIyOSAxNC4wNjYgNTguNzUgMTkuNSBDNjIuNjg2IDIyLjI1NSA2Ni43NTEgMjIuOTc5IDcxLjM3NSAyMy45MzggQzgxLjgzOSAyNi4xNjIgODguNDMyIDMwLjE3NCA5NS43MyAzNy45OTIgQzk4LjQ4NiA0MC40MyAxMDEuMzQ1IDQxLjkwNiAxMDQuNjI1IDQzLjU2MiBDMTEzLjEwMSA0Ny45MTMgMTE3LjAxOCA1Mi41NzggMTIwLjMyIDYxLjQ4OCBDMTIxLjMwOCA2NS4xMzcgMTIxLjI3OCA2OC4yNDIgMTIxIDcyIEMxMjAuNjcgNzIgMTIwLjM0IDcyIDEyMCA3MiBDMTE5LjgxOCA3MS4yMDMgMTE5LjYzNiA3MC40MDcgMTE5LjQ0OSA2OS41ODYgQzExNy40MzMgNjEuMDg2IDExNS42MDIgNTUuMDExIDEwOSA0OSBDMTA2LjkxNCA0Ny44MjUgMTA0Ljc4NSA0Ni43MjEgMTAyLjYyNSA0NS42ODggQzk4LjQgNDMuNTExIDk1LjM0OSA0MS43MDQgOTIuNDM4IDM3LjkzOCBDODYuMjc0IDMwLjExOSA3Ny4zNTMgMjcuODIgNjcuODgzIDI2LjYyMSBDNjMuNzggMjUuNzM3IDYwLjc5MiAyMy43NDkgNTcuMzIgMjEuNDYxIEM1MS41NTQgMTcuODMgNDUuMDMyIDE1Ljg1OSAzOC4yMzQgMTUuOTAyIEMzNy4zNDUgMTUuOTA2IDM2LjQ1NSAxNS45MDkgMzUuNTM5IDE1LjkxMiBDMzQuNjE5IDE1LjkyIDMzLjY5OCAxNS45MjkgMzIuNzUgMTUuOTM4IEMzMi4yODIgMTUuOTQgMzIuMjgyIDE1Ljk0IDI5LjkxNCAxNS45NTEgQzI3LjYwOSAxNS45NjMgMjUuMzA1IDE1Ljk3OSAyMyAxNiBDMjIuNjcgMTUuMDEgMjIuMzQgMTQuMDIgMjIgMTMgQzIxLjAzNiAxMi44NjcgMjAuMDcyIDEyLjczNCAxOS4wNzggMTIuNTk4IEMxNy44MTUgMTIuNDIxIDE2LjU1MiAxMi4yNDQgMTUuMjUgMTIuMDYyIEMxMy45OTcgMTEuODg4IDEyLjc0NCAxMS43MTQgMTEuNDUzIDExLjUzNSBDMy45MyAxMC4zNjkgMy45MyAxMC4zNjkgMSA3IEM4LjgxOSA3LjQ2NiAxNi4zNjQgOC4yMjUgMjQgMTAgQzIyLjAyIDkuMDEgMjAuMDQgOC4wMiAxOCA3IEMxOCA2LjY3IDE4IDYuMzQgMTggNiBDMTkuMTU1IDUuODM1IDE5LjE1NSA1LjgzNSAyNSA1IEMxNi43MjIgMy4xNjkgOC40MDYgMi4wNTMgMCAxIEMwIDAuNjcgMCAwLjM0IDAgMCBaICIgZmlsbD0iI0I0NkU3NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTEwLDE4OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC42NiAwIDEuMzIgMCAyIEMtMC45MDggMi41NzcgLTEuODE1IDMuMTU1IC0yLjc1IDMuNzUgQy04LjczOSA3Ljg5NiAtMTAuMjk3IDEyLjM4NiAtMTEuNTg5IDE5LjIzIEMtMTIuMjU0IDIzLjcxIC0xMi4zNDEgMjguMTY2IC0xMi40MzggMzIuNjg4IEMtMTMuMDcyIDUxLjI0NCAtMTUuNDIgNjkuMjU4IC0yMSA4NyBDLTIxLjIzNyA4Ny43NTcgLTIxLjQ3MyA4OC41MTMgLTIxLjcxNyA4OS4yOTMgQy0yOS4wMDkgMTExLjk3MyAtNDEuMjc0IDEzMS43MDYgLTU1IDE1MSBDLTY0LjMwNSAxNjQuMTMgLTczLjEwNSAxNzYuODE1IC03Ny4yMTEgMTkyLjU4NiBDLTc3LjQ3MSAxOTMuMzgzIC03Ny43MzIgMTk0LjE3OSAtNzggMTk1IEMtNzguNjYgMTk1LjMzIC03OS4zMiAxOTUuNjYgLTgwIDE5NiBDLTc5LjU0NSAxODkuNDY0IC03OC4zNDUgMTg0LjUzNSAtNzUuNDM4IDE3OC42ODggQy03NS4wNzcgMTc3Ljk0NiAtNzQuNzE2IDE3Ny4yMDUgLTc0LjM0NCAxNzYuNDQxIEMtNzEuMDkyIDE2OS45MDcgLTY3LjI0OSAxNjMuOTI3IC02MyAxNTggQy01NC44ODUgMTQ2LjU3MiAtNDYuODkzIDEzNS4yMTMgLTQwIDEyMyBDLTM5LjgxNSAxMjIuNjggLTM5LjgxNSAxMjIuNjggLTM4Ljg4MSAxMjEuMDYzIEMtMjIuODA4IDkzLjEyMiAtMTYuMzUxIDYyLjQzOCAtMTQuOTcxIDMwLjUwNiBDLTE0LjEzOSAxMS44MDcgLTE0LjEzOSAxMS44MDcgLTggNS4xMjUgQy03LjUwNSA0LjU3MSAtNy4wMSA0LjAxNiAtNi41IDMuNDQ1IEMtNC40NjUgMS40ODUgLTIuOTE3IDAgMCAwIFogIiBmaWxsPSIjQTA3Nzc4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2NDEsMTUwKSIvPg0KPHBhdGggZD0iTTAgMCBDMy40ODIgOC43MDYgLTUuOTc3IDI2Ljc2NCAtOS4zNzUgMzUgQy0xMC44NyAzOC40NzQgLTEyLjQxMiA0MS45MjcgLTEzLjk0OSA0NS4zODMgQy0xNC4yOTUgNDYuMTYgLTE0LjY0MSA0Ni45MzcgLTE0Ljk5NyA0Ny43MzggQy0xNS43MDMgNDkuMzE5IC0xNi40MTEgNTAuODk4IC0xNy4xMjQgNTIuNDc1IEMtMTguOTcxIDU2LjU4MyAtMjAuNjM2IDYwLjY4MiAtMjIuMTI1IDY0LjkzOCBDLTIzLjQyNSA2OC4yOTQgLTIzLjcyMiA2OC44MjkgLTI2LjkzOCA3MC44MTIgQy0yNy40NDMgNzEuMDA4IC0yNy40NDMgNzEuMDA4IC0zMCA3MiBDLTMzLjkyIDc1LjQ1NiAtMzYuNTMxIDc5LjE5NyAtMzkgODMuNzUgQy0zOS4zNDcgODQuMzcyIC0zOS42OTQgODQuOTk0IC00MC4wNTEgODUuNjM1IEMtNDEuNDkgODguMjIgLTQyLjkwMiA5MC44MTkgLTQ0LjMwOSA5My40MjIgQy00Ni45MjIgOTguMjMzIC00OS43NTIgMTAyLjg4IC01Mi42ODggMTA3LjUgQy01My4wODEgMTA4LjEyNSAtNTMuNDc0IDEwOC43NDkgLTUzLjg3OSAxMDkuMzkzIEMtNTYuNzYyIDExMy44ODEgLTU2Ljc2MiAxMTMuODgxIC01OSAxMTUgQy01Ny41OTIgMTExLjE4NyAtNTUuODIgMTA3Ljg1OSAtNTMuNjk5IDEwNC4zOTUgQy01My4wNTEgMTAzLjMyOCAtNTIuNDA0IDEwMi4yNjEgLTUxLjczNiAxMDEuMTYyIEMtNTAuMzgyIDk4Ljk0OCAtNDkuMDI4IDk2LjczNSAtNDcuNjc0IDk0LjUyMSBDLTQ0LjcwMiA4OS42MjggLTQxLjgyNSA4NC43OCAtMzkuMzUyIDc5LjYxMyBDLTM3LjI3NiA3NS4zMzkgLTM0Ljc4MiA3MS45NTMgLTMxLjY4OCA2OC4zNzUgQy0yNi4xOCA2MS42OTggLTIyLjQ0MyA1NC42MyAtMTguODQgNDYuNzk2IEMtMTcuMzA1IDQzLjUxNSAtMTUuNTkxIDQwLjMyMiAtMTMuOTEgMzcuMTEzIEMtMTIuODk4IDM0Ljc2MyAtMTIuNDE5IDMyLjUxOCAtMTIgMzAgQy0xMy45OCAzMi4zMSAtMTUuOTYgMzQuNjIgLTE4IDM3IEMtMTguMzMgMzYuMzQgLTE4LjY2IDM1LjY4IC0xOSAzNSBDLTE3LjcxMyAzMi43NzQgLTE2LjM4MiAzMC42ODMgLTE0LjkzOCAyOC41NjIgQy0xMC45NDIgMjIuNTQ0IC03LjMzNyAxNi40MTMgLTQgMTAgQy0zLjM0IDEwIC0yLjY4IDEwIC0yIDEwIEMtMi4xNjUgOS4wMSAtMi4xNjUgOS4wMSAtMyA0IEMtMi4zNCAzLjY3IC0xLjY4IDMuMzQgLTEgMyBDLTAuNjcgMi4wMSAtMC4zNCAxLjAyIDAgMCBaICIgZmlsbD0iI0VGQUFBRSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTg5LDIwOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNDg5IDUuMzc0IDAuNDg5IDUuMzc0IC0xLjYzMyA4LjA5NCBDLTEwLjM0NSAxNS4xMDkgLTI1LjQ0IDEzLjMyMyAtMzYgMTMgQy0zNiA5LjcgLTM2IDYuNCAtMzYgMyBDLTM3LjMyIDIuNjcgLTM4LjY0IDIuMzQgLTQwIDIgQy0zOS4xODMgMS45NzUgLTM4LjM2NiAxLjk1IC0zNy41MjUgMS45MjQgQy0zMy44MDggMS44MDggLTMwLjA5MiAxLjY4NSAtMjYuMzc1IDEuNTYyIEMtMjUuMDkgMS41MjMgLTIzLjgwNSAxLjQ4NCAtMjIuNDggMS40NDMgQy0yMS4yMzcgMS40MDEgLTE5Ljk5MyAxLjM2IC0xOC43MTEgMS4zMTYgQy0xNy41NjkgMS4yOCAtMTYuNDI4IDEuMjQzIC0xNS4yNTEgMS4yMDUgQy0xMC4wODEgMC44NzkgLTUuMjEgLTAuMTI0IDAgMCBaICIgZmlsbD0iI0RBN0Y4OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTE1LDUyMSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzI0LjEyNyA1LjQ1IDQ1LjAwNiAyNC4xMjkgNjIuNDQ5IDQwLjc1OCBDNjUuNDEzIDQzLjM2MyA2OC40MDMgNDUuMjUyIDcxLjk2OSA0Ni45MjIgQzc0LjczOSA0OC4zOTIgNzcuMDQgNTAuMzA2IDc5LjUgNTIuMjUgQzg1LjMxNyA1Ni42ODQgOTEuMzI1IDU5Ljk4MiA5OCA2MyBDOTggNjMuNjYgOTggNjQuMzIgOTggNjUgQzk4LjM4NSA2NS4wOTcgOTguMzg1IDY1LjA5NyAxMDAuMzM2IDY1LjU4NiBDMTAxLjMzOSA2NS44NDYgMTAyLjM0MiA2Ni4xMDcgMTAzLjM3NSA2Ni4zNzUgQzEwNC4zNzMgNjYuNjMgMTA1LjM3IDY2Ljg4NSAxMDYuMzk4IDY3LjE0OCBDMTA5IDY4IDEwOSA2OCAxMTEgNzAgQzExMC4zNCA3MCAxMDkuNjggNzAgMTA5IDcwIEMxMDkgNzAuNjYgMTA5IDcxLjMyIDEwOSA3MiBDMTAzLjI3NSA3Mi41NjUgOTkuNzM1IDcwLjc0OSA5NC44NzUgNjguMDYyIEM5NC4xMjcgNjcuNjU2IDkzLjM3OCA2Ny4yNDkgOTIuNjA3IDY2LjgzIEM4MS41MDUgNjAuNjU1IDcyLjI3NyA1Mi42MjcgNjMgNDQgQzYwLjM2MSA0MS42MzMgNTcuNjg0IDM5LjMxNSA1NSAzNyBDNTQuMDgxIDM2LjE5IDUzLjE2MiAzNS4zODEgNTIuMjE1IDM0LjU0NyBDMzcuNzYxIDIxLjkzNyAyMi4yNzUgMTEuMjUzIDQuNjI1IDMuNjI1IEMxIDIgMSAyIDAgMCBaICIgZmlsbD0iI0UwOTg5RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTcxLDY5KSIvPg0KPHBhdGggZD0iTTAgMCBDNy4yMzIgMC4zNzcgMTMuMzQ3IDEuODMgMjAuMDYyIDQuNSBDMjAuOTcgNC44NTUgMjEuODc4IDUuMjExIDIyLjgxMyA1LjU3NyBDNTIuNDczIDE3LjQ3NCA3NC4xODEgMzYuNjAyIDkzLjA4MiA2Mi4wOTQgQzEwNS4wMzggNzguMTc2IDExOC4zNzUgOTMuODM2IDEzOSA5OCBDMTQ2LjMwNiA5OC45NTkgMTUzLjY1IDk5LjUxNyAxNjEgMTAwIEMxNjEgMTAwLjMzIDE2MSAxMDAuNjYgMTYxIDEwMSBDMTM5Ljg3OCAxMDEuNzc5IDEyNC44NjcgOTguNjE4IDEwOC4zNzUgODQuMzc1IEMxMDEuNTI5IDc3Ljg3NSA5Ni4wMzQgNzAuMzg5IDkwLjM5NSA2Mi44NTYgQzcwLjMyIDM2LjEyMyA0Mi4xMDMgOS4yMDMgNy40NDUgMy41ODYgQzYuNjggMy41MTYgNS45MTQgMy40NDcgNS4xMjUgMy4zNzUgQzQuMzQ0IDMuMyAzLjU2MyAzLjIyNSAyLjc1OCAzLjE0OCBDMi4xNzggMy4wOTkgMS41OTggMy4wNSAxIDMgQzAuNjcgMi4wMSAwLjM0IDEuMDIgMCAwIFogIiBmaWxsPSIjQUY3NzdFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MjQsMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuMzMgMCAwLjY2IDAgMSBDLTAuMzM5IDEuMDA3IC0wLjMzOSAxLjAwNyAtMi4wNTcgMS4wNDQgQy0yNi45MiAxLjY0IC00OC43MDggNC40ODggLTY5IDIwIEMtNjkuNzk4IDIwLjYwMyAtNzAuNTk2IDIxLjIwNyAtNzEuNDE4IDIxLjgyOCBDLTgxLjYwNyAzMC4xNzUgLTkwLjEzMyA0My4wNzEgLTkzIDU2IEMtOTMuNjYgNTYgLTk0LjMyIDU2IC05NSA1NiBDLTk0LjY4NiA0Ny4zMTggLTkzLjc5IDQxLjcgLTg3LjM3NSAzNS40MzggQy04NC42OTMgMzIuNjg1IC04NC4wMTMgMzAuNjYxIC04MyAyNyBDLTgwLjY5NCAyMS4wNTMgLTc0LjkxMiAxNy43MjcgLTcwIDE0IEMtNjkuMTA0IDEzLjMxNyAtNjguMjA4IDEyLjYzNCAtNjcuMjg1IDExLjkzIEMtNjAuNDU3IDcuMTM3IC01NC4yNzEgNS42NDQgLTQ2IDUgQy00NiA0LjAxIC00NiAzLjAyIC00NiAyIEMtMzEuMDk4IC0xLjA5MSAtMTUuMDggLTMuMDk2IDAgMCBaICIgZmlsbD0iI0Q2ODY5MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTU0LDY0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC40MDIgMC4wMSAwLjQwMiAwLjAxIDIuNDM4IDAuMDYyIEMyLjQzOCAwLjcyMiAyLjQzOCAxLjM4MiAyLjQzOCAyLjA2MiBDMS41OCAyLjM4NiAwLjcyMyAyLjcxIC0wLjE2IDMuMDQzIEMtMTAuMTc0IDYuOTI1IC0xOS43NzYgMTEuNDQgLTI5LjM5NCAxNi4yMDkgQy0zMy44NyAxOC40MjcgLTM4LjM1NSAyMC42MjUgLTQyLjg0IDIyLjgyNCBDLTQzLjczOSAyMy4yNjUgLTQ0LjYzOCAyMy43MDcgLTQ1LjU2NSAyNC4xNjEgQy01NC4zNTYgMjguNDY3IC02My4xOTcgMzIuNjYyIC03Mi4wNjIgMzYuODEyIEMtNzIuNDA3IDM2Ljk3NCAtNzIuNDA3IDM2Ljk3NCAtNzQuMTUzIDM3Ljc5NCBDLTc2LjA2OSAzOC42OTMgLTc3Ljk4NyAzOS41OSAtNzkuOTA2IDQwLjQ4NCBDLTgwLjk4MSA0MC45ODUgLTgyLjA1NSA0MS40ODcgLTgzLjE2MiA0Mi4wMDMgQy04NS41NjIgNDMuMDYyIC04NS41NjIgNDMuMDYyIC04Ni41NjIgNDMuMDYyIEMtODYuNjcyIDQyLjM2MSAtODYuNzgyIDQxLjY2IC04Ni44OTUgNDAuOTM4IEMtODcuODkyIDM0Ljk3MiAtODkuMjQ0IDI5LjY0OSAtOTEuNTYyIDI0LjA2MiBDLTg5LjI5NCAyMy4zNjQgLTg3LjAyNCAyMi42NzkgLTg0Ljc1IDIyIEMtODQuMTA3IDIxLjgwMSAtODMuNDY1IDIxLjYwMiAtODIuODAzIDIxLjM5NiBDLTc3LjkwMiAxOS45NDkgLTc3LjkwMiAxOS45NDkgLTc0LjU2MiAyMS4wNjIgQy03Ni4zNzcgMjEuNzIyIC03Ni4zNzcgMjEuNzIyIC04NS41NjIgMjUuMDYyIEMtNzkuNDIxIDI0LjQ3OCAtNzMuNTU2IDIzLjUyMiAtNjcuNTYyIDIyLjA2MiBDLTcwLjc2NiAyNC43NzYgLTczLjgyNSAyNS45OTMgLTc3LjgxMiAyNy4yNSBDLTc4Ljg5IDI3LjU5NCAtNzkuOTY4IDI3LjkzOCAtODEuMDc4IDI4LjI5MyBDLTgxLjg5OCAyOC41NDcgLTgyLjcxOCAyOC44MDEgLTgzLjU2MiAyOS4wNjIgQy04Mi45MDMgMjkuNzIyIC04Mi4yNDMgMzAuMzgyIC04MS41NjIgMzEuMDYyIEMtODEuMjMyIDMxLjM5MiAtODAuOTAzIDMxLjcyMiAtODAuNTYyIDMyLjA2MiBDLTc5LjAzIDMxLjgxMSAtNzcuNTEgMzEuNDg3IC03NiAzMS4xMjUgQy03NS4xNzQgMzAuOTMgLTc0LjM0NyAzMC43MzYgLTczLjQ5NiAzMC41MzUgQy03Mi44NTggMzAuMzc5IC03Mi4yMiAzMC4yMjMgLTcxLjU2MiAzMC4wNjIgQy03MS41NjIgMzAuNzIyIC03MS41NjIgMzEuMzgyIC03MS41NjIgMzIuMDYyIEMtNjQuMDE0IDMwLjczMSAtNTcuNjIgMjcuMjg5IC01MC44NzggMjMuODE0IEMtNDcuMzQ5IDIxLjk5NiAtNDMuODA2IDIwLjIwNCAtNDAuMjYyIDE4LjQxNCBDLTM5LjU0MiAxOC4wNSAtMzguODIyIDE3LjY4NiAtMzguMDggMTcuMzExIEMtMjkuNDc5IDEyLjk4MyAtMjAuNzQxIDguOTYgLTExLjk4MyA0Ljk2MiBDLTEwLjg4NyA0LjQ2IC05Ljc5IDMuOTU4IC04LjY2IDMuNDQxIEMtNy42OTYgMy4wMDQgLTYuNzMyIDIuNTY2IC01LjczOSAyLjExNSBDLTEuNDM5IDAuMDM1IC0xLjQzOSAwLjAzNSAwIDAgWiAiIGZpbGw9IiNFMUJEQkQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMxNy41NjI1LDIxNy45Mzc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMTIuNTcyIDYuNDk0IDIzLjEyNiA5LjExMyAzNy4zMTQgOS4yMjEgQzM4LjQzOCA5LjIzMiAzOS41NjIgOS4yNDIgNDAuNzIgOS4yNTMgQzQ3Ljc1NSA5LjE3OSA1NC4xNDUgOC4yNDYgNjAuOTU5IDYuNDkyIEM2NC4yMjEgNS42NjUgNjcuNDE0IDUuMTcyIDcwLjc1MiA0Ljc4NCBDNTkuOTAyIDE0LjExMSA0MS4wMDIgMTIuNzYgMjcuNzAyIDEyLjAzNyBDMTEuNzUgMTAuNjY5IC0zLjU5OSAxLjM3OSAtMTcuNTQ5IC01Ljk1IEMtMjAuNDQ2IC03LjMwOSAtMjMuMTk4IC04LjExIC0yNi4zMTEgLTguODQxIEMtMjcuMzEyIC05LjA4MSAtMjguMzE0IC05LjMyMSAtMjkuMzQ2IC05LjU2OCBDLTMwLjMwNCAtOS43ODIgLTMxLjI2MSAtOS45OTYgLTMyLjI0OCAtMTAuMjE2IEMtMzMuMDg3IC0xMC40MDkgLTMzLjkyNyAtMTAuNjAzIC0zNC43OTEgLTEwLjgwMiBDLTM3LjQxOCAtMTEuMjQ1IC0zOS44MzggLTExLjI4IC00Mi40OTggLTExLjIxNiBDLTQ0LjA4MSAtMTEuMTc5IC00NS42NjYgLTExLjE2OSAtNDcuMjQ4IC0xMS4yMTYgQy00Ny40MTMgLTExLjM4MSAtNDcuNDEzIC0xMS4zODEgLTQ4LjI0OCAtMTIuMjE2IEMtNTUuNjAyIC0xMi42NjYgLTYxLjkxNCAtMTEuMzQ3IC02OC45OTggLTkuNDY2IEMtNzAuMDU2IC05LjE5NSAtNzEuMTEzIC04LjkyMyAtNzIuMjAzIC04LjY0MyBDLTc4Ljc2NyAtNi45MzggLTg1LjI0OSAtNS4wOSAtOTEuNjYyIC0yLjg4IEMtOTQuNjA0IC0yLjEyNSAtOTcuMjI0IC0yLjEwMSAtMTAwLjI0OCAtMi4yMTYgQy05OS4yNDggLTQuMjE2IC05OS4yNDggLTQuMjE2IC05Ni44NjMgLTUuMTQ2IEMtOTMuNDEgLTYuMTc4IC04OS45NTggLTcuMjA4IC04Ni40OTggLTguMjE2IEMtODUuMzI0IC04LjU3MiAtODQuMTUgLTguOTI4IC04Mi45NCAtOS4yOTQgQy01Mi40MyAtMTguMjg5IC0yNy42NzggLTE0LjQgMCAwIFogIiBmaWxsPSIjQUI1ODYzIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MzQuMjQ4MjkxMDE1NjI1LDEyNC4yMTYwNjQ0NTMxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC4zMDYgMy4wMjIgLTAuOTY4IDMuOTcgLTMuMjMgNi4wNzggQy0xNy43NzQgMTYuNzYgLTM0LjY4NCAyOC4xNzQgLTUzLjI3IDI4LjA5OCBDLTUzLjk1MSAyOC4wOTYgLTU0LjYzMiAyOC4wOTUgLTU1LjMzMyAyOC4wOTMgQy01Ny40OTMgMjguMDg4IC01OS42NTMgMjguMDc1IC02MS44MTIgMjguMDYyIEMtNjMuMjgzIDI4LjA1NyAtNjQuNzU0IDI4LjA1MyAtNjYuMjI1IDI4LjA0OSBDLTY5LjgxNiAyOC4wMzggLTczLjQwOCAyOC4wMjEgLTc3IDI4IEMtNzcuMzMgMjcuMDEgLTc3LjY2IDI2LjAyIC03OCAyNSBDLTc3LjM0MSAyNC45ODUgLTc2LjY4MiAyNC45NzEgLTc2LjAwMyAyNC45NTYgQy01MS44MjEgMjQuMzU4IC01MS44MjEgMjQuMzU4IC00MSAyMSBDLTQwLjIxMiAyMC43ODUgLTM5LjQyNSAyMC41NjkgLTM4LjYxMyAyMC4zNDggQy0yOC44NDggMTcuNDY3IC0yMC4zMDMgMTEuNzQxIC0xMiA2IEMtMy4yMTYgMCAtMy4yMTYgMCAwIDAgWiAiIGZpbGw9IiNGOEJCQkUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDczNywxMDUpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjY0IDAgNS4yOCAwIDggMCBDOC45MjggNC4zMzMgOC45MjggNy42NjcgOCAxMiBDOC44MjUgMTIuMTY1IDguODI1IDEyLjE2NSAxMyAxMyBDMTQuMTQ5IDMzLjcyMyAxNC4xNDkgMzMuNzIzIDcgNDIgQzUuODQ1IDQxLjU0NiA0LjY5IDQxLjA5MiAzLjUgNDAuNjI1IEMwLjU0OCAzOS44NDUgLTAuNTY1IDM5Ljc3NCAtMy4zMTIgNDEuMjAzIEMtNS4zMDEgNDIuNzIzIC03LjE3OCA0NC4yODUgLTkgNDYgQy03LjA2OSA0MS4xODggLTMuMjc3IDM4LjU5MSAwLjU5IDM1LjMxNiBDMi45NjggMzMuMDMxIDQuNDUzIDMwLjg5NSA2IDI4IEM1LjY3IDI3LjY3IDUuMzQgMjcuMzQgNSAyNyBDNC4zNCAyNi4wMSAzLjY4IDI1LjAyIDMgMjQgQzMuNjYgMjMuMDEgNC4zMiAyMi4wMiA1IDIxIEM1IDIwLjAxIDUgMTkuMDIgNSAxOCBDNC4zNCAxOC4zMyA0LjM0IDE4LjMzIDEgMjAgQzEuMzMgMTguMDIgMS42NiAxNi4wNCAyIDE0IEMyLjMzIDE0IDIuNjYgMTQgMyAxNCBDMy4wODEgOS44NjUgMy4xNDIgNS45OTggMiAyIEMxLjM0IDEuMzQgMC42OCAwLjY4IDAgMCBaICIgZmlsbD0iI0Q1OTc5QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODcyLDIzMCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC4zMyAwIDAuNjYgMCAxIEMtMC44MyAxLjEyNCAtMS42NiAxLjI0OCAtMi41MTYgMS4zNzUgQy0xNC4zNjYgMy4zNTggLTI1Ljc0OCA2LjY3NiAtMzcuMjY2IDEwLjA2MiBDLTU1LjUzNyAxNS4zOTYgLTczLjE0NCAxOC4xOTEgLTkyLjE4OCAxOC4xMjUgQy05My4zMTEgMTguMTI5IC05NC40MzQgMTguMTMzIC05NS41OTIgMTguMTM3IEMtMTAxLjQ2OCAxOC4xMyAtMTA3LjIxNSAxOC4wOTUgLTExMyAxNyBDLTExMy4zMyAxNi4zNCAtMTEzLjY2IDE1LjY4IC0xMTQgMTUgQy0xMTAuNTkxIDEzLjk1MyAtMTA3LjUyNCAxMy45MTMgLTEwMy45NjkgMTMuOTczIEMtMTAyLjc3NiAxMy45ODcgLTEwMS41ODMgMTQuMDAxIC0xMDAuMzU0IDE0LjAxNSBDLTk5LjcxOCAxNC4wMjMgLTk5LjcxOCAxNC4wMjMgLTk2LjUgMTQuMDYyIEMtNzAuMjE3IDE0LjE4NCAtNDUuOTg2IDEwLjI2NCAtMjEuMTMgMS41MDMgQy0xMy43MTggLTAuOTY4IC03LjcxMyAtMS4yMTggMCAwIFogIiBmaWxsPSIjRjJCMkIzIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1NzUsMTEwKSIvPg0KPHBhdGggZD0iTTAgMCBDNi4yMTIgMS4xNzEgMTEuODA3IDIuODk1IDE3LjU2MiA1LjUgQzE4LjMzNSA1Ljg0NyAxOS4xMDcgNi4xOTUgMTkuOTAzIDYuNTUzIEMzMi42MDUgMTIuNDM3IDQ0LjA0MiAyMC4zNDEgNTUgMjkgQzU1LjkxMSAyOS43MTggNTYuODIzIDMwLjQzNiA1Ny43NjIgMzEuMTc2IEM2Mi42MTQgMzUuMDczIDY3LjI2NCAzOS4xMyA3MS44MTIgNDMuMzc1IEM5MC43OCA2MC45ODkgMTA5LjkwOCA3My40MTEgMTM2LjM3NSA3NC41NjIgQzEzNy4zMDIgNzQuNjA2IDEzOC4yMjkgNzQuNjQ5IDEzOS4xODQgNzQuNjkzIEMxNDEuNDU2IDc0Ljc5OSAxNDMuNzI4IDc0LjkwMSAxNDYgNzUgQzE0MS45MzEgNzcuNzEzIDEzOC43ODEgNzcuMzQ0IDEzNCA3Ny4zMTIgQzEzMy4xNDEgNzcuMzA4IDEzMi4yODIgNzcuMzAzIDEzMS4zOTYgNzcuMjk4IEMxMjQuODU0IDc3LjE3NyAxMTkuMTQgNzYuMzUgMTEzIDc0IEMxMTIuMDQxIDczLjY2IDExMS4wODIgNzMuMzE5IDExMC4wOTQgNzIuOTY5IEM5NC42NDUgNjcuMDc2IDgyLjUzNCA1Ni4wNTggNzAuNTYyIDQ1IEM2NC44NyAzOS43ODYgNTguOTA0IDM1LjAwNSA1Mi43NTkgMzAuMzM5IEM1MS42MjggMjkuNDc4IDUwLjUwMiAyOC42MSA0OS4zODIgMjcuNzM1IEMzNC41MjQgMTYuMTM4IDE3LjIxMyA2Ljk0OSAtMSAyIEMtMC42NyAxLjM0IC0wLjM0IDAuNjggMCAwIFogIiBmaWxsPSIjQjU4NTg5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNjUsNDQpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjMgMC4zMyA2LjYgMC42NiAxMCAxIEMxMCAyLjMyIDEwIDMuNjQgMTAgNSBDMTMuMyA1IDE2LjYgNSAyMCA1IEMyMC4zMyA2LjMyIDIwLjY2IDcuNjQgMjEgOSBDMjMuNjQgOS4zMyAyNi4yOCA5LjY2IDI5IDEwIEMyOS4xODggMTIuMzc1IDI5LjE4OCAxMi4zNzUgMjkgMTUgQzI4LjAxIDE1LjY2IDI3LjAyIDE2LjMyIDI2IDE3IEMyNS42MjUgMTkuNSAyNS42MjUgMTkuNSAyNiAyMiBDMjYuOTkgMjIuNjYgMjcuOTggMjMuMzIgMjkgMjQgQzMwLjQxMiAyOC4yMzcgMzAuNzI5IDMzLjU4NSAzMCAzOCBDMjkuMDEgMzguNjYgMjguMDIgMzkuMzIgMjcgNDAgQzI1LjE5NiAzNy4yNDEgMjQuOTg3IDM2LjExIDI1LjM3NSAzMi43NSBDMjUuNTgxIDMxLjg0MyAyNS43ODggMzAuOTM1IDI2IDMwIEMyNS4wMSAyOS42NyAyNC4wMiAyOS4zNCAyMyAyOSBDMjIuOTE4IDI4LjAxIDIyLjgzNSAyNy4wMiAyMi43NSAyNiBDMjIuMDE2IDIxLjQ3NyAyMS4yNCAxNy40MDQgMTggMTQgQzE0Ljc2MSAxMi42MzggMTEuNjE2IDExLjc2MiA4LjE5MSAxMC45ODQgQzQuNjQ4IDkuODkyIDIuNjIzIDguNjA0IDAgNiBDLTAuMzEyIDIuNzUgLTAuMzEyIDIuNzUgMCAwIFogIiBmaWxsPSIjREVBMEExIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDYsMjA4KSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjMzIDAgMC42NiAwIDEgQy0xLjI2NyAxLjEzMyAtMi41MzQgMS4yNjYgLTMuODQgMS40MDIgQy01LjUzOSAxLjU4MSAtNy4yMzggMS43NTkgLTguOTM4IDEuOTM4IEMtOS43NjggMi4wMjUgLTEwLjU5OSAyLjExMiAtMTEuNDU1IDIuMjAxIEMtMTYuOTcyIDIuNzgxIC0yMi40ODcgMy4zODIgLTI4IDQgQy0yOCA0LjY2IC0yOCA1LjMyIC0yOCA2IEMtMzAuMzk1IDYuNjQ4IC0zMi43OTEgNy4yOTMgLTM1LjE4OCA3LjkzOCBDLTM1Ljg2MSA4LjEyIC0zNi41MzUgOC4zMDIgLTM3LjIyOSA4LjQ5IEMtNDAuMTA5IDkuMjYzIC00Mi45MDMgOS45ODcgLTQ1Ljg2MyAxMC4zNzkgQy00Ni41NjggMTAuNTg0IC00Ny4yNzQgMTAuNzg5IC00OCAxMSBDLTQ4LjcwNCAxMi4zMTQgLTQ5LjM2NyAxMy42NSAtNTAgMTUgQy01Mi4yODUgMTYuNjQxIC01Mi4yODUgMTYuNjQxIC01NS4wNjIgMTguMjUgQy01OS45NyAyMS4yMjcgLTY0LjA3NCAyNC41NDMgLTY4LjIyMyAyOC40OTYgQy03MCAzMCAtNzAgMzAgLTcyIDMwIEMtNzIuMTI0IDMwLjUzNiAtNzIuMjQ4IDMxLjA3MyAtNzIuMzc1IDMxLjYyNSBDLTczLjgyNCAzNy4xMzMgLTc1LjY2NyA0MS4zMzQgLTc5IDQ2IEMtNzkuOTkgNDUuMzQgLTgwLjk4IDQ0LjY4IC04MiA0NCBDLTgyIDQzLjM0IC04MiA0Mi42OCAtODIgNDIgQy04Mi4xNjUgNDEuNTA1IC04Mi4xNjUgNDEuNTA1IC04MyAzOSBDLTgyLjQzMiAzOC4zNzEgLTgxLjg2MyAzNy43NDIgLTgxLjI3NyAzNy4wOTQgQy03Ni45NDggMzIuMjk1IC03Mi42NDQgMjcuNDc4IC02OC40MSAyMi41OTQgQy02Ny4zMTYgMjEuMzU3IC02Ni4xNjggMjAuMTY4IC02NSAxOSBDLTY1LjY2IDE4LjY3IC02Ni4zMiAxOC4zNCAtNjcgMTggQy02NC44ODIgMTUuODgyIC02My4wMDIgMTUuMDggLTYwLjI2MiAxMy45NjkgQy01OC42MzYgMTMuMjcyIC01Ny4wMzYgMTIuNTE0IC01NS40NTcgMTEuNzE5IEMtMzcuNDY3IDIuNzgzIC0yMC4wNzIgLTEuMzQ4IDAgMCBaICIgZmlsbD0iI0UzOTE5QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTQ1LDU3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4xNjUgMC40OTUgMC4xNjUgMC40OTUgMSAzIEMxLjY2IDMgMi4zMiAzIDMgMyBDMyAyLjM0IDMgMS42OCAzIDEgQzMuOTkgMC42NyA0Ljk4IDAuMzQgNiAwIEMxLjUwMSAxNS40NzMgLTYuNzgxIDI1LjE2MSAtMjAuNjkxIDMzLjQwMiBDLTI1LjM1NiAzNS42NTUgLTI5Ljg2MiAzNi41ODggLTM1IDM3IEMtMzQuOTAyIDM0LjcwMyAtMzQuOTAyIDM0LjcwMyAtMzQgMzIgQy0zMS4xOTEgMzAuMjk3IC0zMS4xOTEgMzAuMjk3IC0yNy41NjIgMjguNzUgQy0yMC43MiAyNS42MzUgLTE0LjkyNSAyMS44MDUgLTEwIDE2IEMtOS42NTQgMTQuNjcgLTkuMzE4IDEzLjMzNyAtOSAxMiBDLTguMDEgMTEuNjcgLTcuMDIgMTEuMzQgLTYgMTEgQy00LjM5NSA4LjQ5NiAtNC4zOTUgOC40OTYgLTIuODEyIDUuNDM4IEMtMi4yODMgNC40MjYgLTEuNzUzIDMuNDE0IC0xLjIwNyAyLjM3MSBDLTAuODA5IDEuNTg5IC0wLjQxIDAuODA2IDAgMCBaICIgZmlsbD0iI0YzQTNBRCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTE2LDE1NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuNjc0IDAuNjQ4IDMuMzM4IDEuMzIyIDUgMiBDNS42NDMgMi4yNDUgNi4yODYgMi40OSA2Ljk0OSAyLjc0MiBDMTkuODA0IDcuOTU4IDMyLjEyNSAxOC4wNTYgMzkuODQ0IDI5LjU2NiBDNDAuMjI1IDMwLjAzOSA0MC42MDcgMzAuNTEzIDQxIDMxIEM0MS42NiAzMSA0Mi4zMiAzMSA0MyAzMSBDNDcuOTYyIDQwLjg0MSA1Mi4xNjQgNTAuMDMxIDU0IDYxIEM1NC4yMjcgNjIuMTM0IDU0LjQ1NCA2My4yNjkgNTQuNjg4IDY0LjQzOCBDNTUuMiA3MC4yODQgNTUuMDczIDc2LjEzNiA1NSA4MiBDNTQuMzQgODIgNTMuNjggODIgNTMgODIgQzUyLjY3IDc2LjcyIDUyLjM0IDcxLjQ0IDUyIDY2IEM1MS4wMSA2NS42NyA1MC4wMiA2NS4zNCA0OSA2NSBDNDguMjA5IDYyLjY0MiA0Ny42MDIgNjAuNDE2IDQ3LjA2MiA1OCBDNDUuNjAxIDUxLjk3MSA0My43NDcgNDYuNTkyIDQxIDQxIEM0MS42NiA0MSA0Mi4zMiA0MSA0MyA0MSBDNDMuNjYgNDEuNjYgNDQuMzIgNDIuMzIgNDUgNDMgQzMxLjYwOSAyMC43OTkgMzEuNjA5IDIwLjc5OSAyMiAxNiBDMjAuMDM0IDE0LjU1OSAxOC4wOTcgMTMuMDc4IDE2LjE4OCAxMS41NjIgQzExLjgyOSA4LjIwOSA3LjgyIDUuNjk4IDIuNjQ1IDMuODUyIEMxIDMgMSAzIDAgMCBaICIgZmlsbD0iI0NCNzQ4MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODg5LDY0KSIvPg0KPHBhdGggZD0iTTAgMCBDLTIuMzAyIDIuMzAyIC0zLjM2NSAyLjQ4MSAtNi40ODggMy4xNTYgQy0zNy4yNzMgMTAuMjI4IC02Mi4wODkgMjYuNzc0IC04NS44MjYgNDcuMTE5IEMtOTguMjc1IDU3Ljc4NiAtMTExLjUzMyA2OC4zNTcgLTEyNi44NDQgNzQuNTk0IEMtMTMwIDc2IC0xMzAgNzYgLTEzMSA3OCBDLTEzNC45NiA3OCAtMTM4LjkyIDc4IC0xNDMgNzggQy0xNDAuNzUyIDc1Ljc1MiAtMTM4Ljk1OSA3NS4zMjQgLTEzNS45NSA3NC41MDYgQy0xMTUuNzY3IDY4Ljk3NSAtMTAwLjE2MyA1NS45MzUgLTg0LjU2MiA0Mi41IEMtNjQuNDY2IDI1LjIzMyAtNDEuNDk5IDkuNzQ2IC0xNS45MzggMiBDLTE1LjU5OCAxLjg5NiAtMTUuNTk4IDEuODk2IC0xMy44ODMgMS4zNyBDLTkuMDk1IDAuMDIzIC00LjkxOCAtMC4xNzUgMCAwIFogIiBmaWxsPSIjQjU3Rjg1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MjksNDUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjM0OSAwLjAwMSAwLjM0OSAwLjAwMSAyLjExOCAwLjAwNiBDMi44MiAwLjAwNyAzLjUyMiAwLjAwNyA0LjI0NSAwLjAwOCBDMzQuNjI3IDAuMTE2IDYyLjg5OCA5Ljc0MyA4NC43NDMgMzEuMzgxIEM5NC44NTMgNDEuNzI0IDEwMi4wMTMgNTMuMzQ4IDEwNy4yNDMgNjYuODE5IEMxMDcuNDk5IDY3LjQ2OSAxMDcuNzU0IDY4LjExOSAxMDguMDE4IDY4Ljc4OSBDMTA5LjU5NSA3My4xMSAxMDkuOTc5IDc2LjgwMiAxMDkuNzQzIDgxLjM4MSBDMTA4LjAyMyA3OC4yNzkgMTA2LjkzOSA3NS4wNTkgMTA1Ljg0MSA3MS42OTYgQzEwMS40NDYgNTguMzg3IDk1LjEzNyA0Ni45MDYgODUuNzQzIDM2LjM4MSBDODUuMDA2IDM1LjU1IDg0LjI2OCAzNC43MTggODMuNTA5IDMzLjg2MiBDNjQuODAxIDEzLjk2MSAzNi42ODYgMy45MzcgOS44NjQgMy4wNjUgQzYuOTcgMi45NzYgNC4wNzUgMi44OTcgMS4xOCAyLjgxOSBDLTAuMzIgMi43NzUgLTEuODIxIDIuNzMyIC0zLjMyMiAyLjY4OCBDLTYuOTY3IDIuNTgyIC0xMC42MTIgMi40OCAtMTQuMjU3IDIuMzgxIEMtMTAuNjM4IC0xLjIzOCAtNC45MDIgMC4wMDIgMCAwIFogIiBmaWxsPSIjQjc4MDg2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDQuMjU3MDQ5NTYwNTQ2OSw0Mi42MTg5NTc1MTk1MzEyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMDcyIDAuMjQ4IDIuMTQ1IDAuNDk1IDMuMjUgMC43NSBDMy40MTUgMS4yNDUgMy40MTUgMS4yNDUgNC4yNSAzLjc1IEMzLjI4MSA0LjAzOSAyLjMxMSA0LjMyNyAxLjMxMiA0LjYyNSBDLTYuMTY5IDcuODM4IC0xMS4wMDYgMTUuNzc0IC0xNS44NzUgMjIgQy0yMS4xNDkgMjguNjM5IC0yNi4yODkgMzMuNzUgLTM0Ljc1IDM1Ljc1IEMtMzguMjUgMzUuOTM4IC0zOC4yNSAzNS45MzggLTQwLjc1IDM1Ljc1IEMtNDEuNzQzIDMzLjIyNCAtNDEuODk3IDMyLjExNyAtNDAuODc1IDI5LjU2MiBDLTM4LjM5MSAyNy40NDMgLTM3LjgyMSAyNy42MDcgLTM0LjY4OCAyNy41NjIgQy0yNS44NzYgMjYuODggLTIwLjM4MyAxOC41NjQgLTE0Ljk3IDEyLjMwNyBDLTEzLjQzOCAxMC41MTEgLTExLjkyNCA4LjcwMSAtMTAuNDE0IDYuODg3IEMtNC4zNDggLTAuMjkgLTQuMzQ4IC0wLjI5IDAgMCBaICIgZmlsbD0iI0Y1QkRCRSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQ1Ljc1LDQwMi4yNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC45OSAxLjk4IDEuOTggMyAzIEMzLjY2IDIuNjcgNC4zMiAyLjM0IDUgMiBDNS4wMzcgMi42NTUgNS4wNzUgMy4zMSA1LjExMyAzLjk4NCBDNS42MzYgMTEuMjQ0IDcuMDU2IDE3Ljk5NCA5IDI1IEM5LjY2IDIzLjM1IDEwLjMyIDIxLjcgMTEgMjAgQzEzLjEwOCAyMy4xNjMgMTMuOTc5IDI1LjgwOCAxNS4wNjIgMjkuNDM4IEMxNS40MDQgMzAuNTcxIDE1Ljc0NiAzMS43MDQgMTYuMDk4IDMyLjg3MSBDMTYuNzgxIDM1LjI0MSAxNy40MjggMzcuNjAyIDE4IDQwIEMxOC42NiA0MCAxOS4zMiA0MCAyMCA0MCBDMjAgNDAuNjYgMjAgNDEuMzIgMjAgNDIgQzE5LjAxIDQyIDE4LjAyIDQyIDE3IDQyIEMxOS4zNzMgNDkuNDg2IDIyLjUxNSA1Ni4xMTIgMjYuNDM4IDYyLjg3NSBDMjkuNjIzIDY4LjQ2OSAzMi42NzUgNzMuOTg0IDM1IDgwIEMzNS40NTUgODEuMTU5IDM1LjkxIDgyLjMxOCAzNi4zNzkgODMuNTEyIEM0MC40NzkgOTQuMzI1IDQwLjQ3OSA5NC4zMjUgMzkgOTggQzM4LjY0OSA5Ni44NjYgMzguMjk5IDk1LjczMSAzNy45MzggOTQuNTYyIEMzNC4yNTIgODMuNjQyIDI5Ljg1NiA3My4xNjcgMjQuMTg4IDYzLjEyNSBDMjMuNzY2IDYyLjM3OCAyMy4zNDUgNjEuNjMyIDIyLjkxMSA2MC44NjIgQzIxLjE4IDU3LjgxMiAxOS40NDIgNTQuNzY2IDE3LjY4OCA1MS43MjggQzEwLjgwOCAzOS43MiA2LjI5MSAyNy43NjkgMi42NiAxNC40MTYgQzIuMDc0IDEyLjI3MiAxLjQ1NCAxMC4xNDIgMC44MiA4LjAxMiBDMC4wNDggNS4xNzcgLTAuMTc3IDIuOTE4IDAgMCBaICIgZmlsbD0iI0FFNUM2NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDM5LDIwNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxIDUuMjggMSAxMC41NiAxIDE2IEMyLjMyIDE2IDMuNjQgMTYgNSAxNiBDNSAxNS4wMSA1IDE0LjAyIDUgMTMgQzUuNjYgMTMgNi4zMiAxMyA3IDEzIEM2LjgzNSAxNC4xOTYgNi42NyAxNS4zOTMgNi41IDE2LjYyNSBDNi4xNTkgMTkuMjg5IDYgMjEuNzM2IDYgMjQuNDM4IEM2IDI1LjI4MyA2IDI2LjEyOSA2IDI3IEM1LjY3IDI3LjMzIDUuMzQgMjcuNjYgNSAyOCBDNC44NjcgMjkuODEyIDQuODY3IDI5LjgxMiA0Ljg3NSAzMiBDNC44NzIgMzIuNzIyIDQuODcgMzMuNDQ0IDQuODY3IDM0LjE4OCBDNSAzNiA1IDM2IDYgMzcgQzEwLjcxNiAzNi43NDMgMTQuMTgxIDM1Ljk5OSAxOC40MzggMzMuOTczIEMyNC43ODYgMzEuMzczIDMwLjc4NiAzMS40ODIgMzcuNTYyIDMxLjYyNSBDMzguMTQ2IDMxLjYyNiAzOC4xNDYgMzEuNjI2IDQxLjEgMzEuNjI5IEM0OS4zNzIgMzEuNzEzIDU3LjE0OCAzMi4yNjYgNjQuNjI1IDM2LjA2MiBDNjguNDg3IDM3Ljg4OCA3MS43NTQgMzguNjM5IDc2IDM5IEM3NiAzOS42NiA3NiA0MC4zMiA3NiA0MSBDNzAuMzA4IDQxLjMxIDY2LjE5MyA0MC42NCA2MC44ODMgMzguNTU5IEM1OSAzOCA1OSAzOCA1NyAzOSBDNTYuMDEgMzguMzQgNTUuMDIgMzcuNjggNTQgMzcgQzU0IDM2LjY3IDU0IDM2LjM0IDU0IDM2IEM0MC42NzIgMzMuMjk5IDI2LjYwNCAzMy44ODkgMTQgMzkgQzEwLjQwNyA0MC4xOTggNy43NzMgNDAuMzMxIDQgNDAgQzEuODAyIDM4LjQ5NyAxLjgwMiAzOC40OTcgMCAzNiBDLTAuMzQ5IDMzLjExIC0wLjQ2OCAzMC42MTQgLTAuMzkxIDI3LjczNCBDLTAuMzg1IDI2Ljk0MSAtMC4zNzkgMjYuMTQ4IC0wLjM3MyAyNS4zMyBDLTAuMzUxIDIyLjgwMyAtMC4zMDEgMjAuMjc3IC0wLjI1IDE3Ljc1IEMtMC4yMyAxNi4wMzQgLTAuMjEyIDE0LjMxOCAtMC4xOTUgMTIuNjAyIEMtMC4xNTEgOC40IC0wLjA4MiA0LjIgMCAwIFogIiBmaWxsPSIjRUJCNEI2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDYsNjA2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjE2NSAwLjMzIDAuMTY1IDIgMSBDLTIuODg3IDYuNTg1IC03Ljk0NyAxMC45MTIgLTE0LjM3NSAxNC41NjIgQy0xNC45ODIgMTQuOTA5IC0xNS41ODggMTUuMjU1IC0xNi4yMTMgMTUuNjExIEMtMTkuMDIgMTcuMTQ1IC0yMC43NTMgMTggLTI0IDE4IEMtMjQuMTY1IDE4LjgyNSAtMjQuMTY1IDE4LjgyNSAtMjUgMjMgQy0yMS4wNCAyMi4wMSAtMTcuMDggMjEuMDIgLTEzIDIwIEMtMTIuODM1IDIwLjY2IC0xMi44MzUgMjAuNjYgLTEyIDI0IEMtMTYuNzA5IDI2Ljc5NCAtMjAuNTA3IDI3LjM5IC0yNS44NzUgMjcuMTg4IEMtMjYuNTYzIDI3LjE3NCAtMjcuMjUyIDI3LjE2IC0yNy45NjEgMjcuMTQ2IEMtMjkuNjQxIDI3LjExMSAtMzEuMzIxIDI3LjA1OCAtMzMgMjcgQy0zMyAyNi4wMSAtMzMgMjUuMDIgLTMzIDI0IEMtMzUuNzg0IDIzLjIyNyAtMzcuNDczIDIyLjgyNCAtNDAuMjUgMjMuNzUgQy00MiAyNSAtNDIgMjUgLTQzIDI4IEMtNDUuMzEgMjguMzMgLTQ3LjYyIDI4LjY2IC01MCAyOSBDLTQ5LjY3IDI3LjY4IC00OS4zNCAyNi4zNiAtNDkgMjUgQy01NC4yOCAyNS4zMyAtNTkuNTYgMjUuNjYgLTY1IDI2IEMtNjQuMDEgMjYuNjYgLTYzLjAyIDI3LjMyIC02MiAyOCBDLTYzIDI5IC02MyAyOSAtNjYuMDYyIDI5LjA2MiBDLTY3LjAzMiAyOS4wNDIgLTY4LjAwMSAyOS4wMjEgLTY5IDI5IEMtNjguNjg4IDI3LjEyNSAtNjguNjg4IDI3LjEyNSAtNjggMjUgQy02NC42NDkgMjIuNzY2IC02My4wMjcgMjIuNjIxIC01OS4wNzQgMjIuMjg5IEMtNTguNDgzIDIyLjIzNSAtNTguNDgzIDIyLjIzNSAtNTUuNDkgMjEuOTYyIEMtNTQuMjM1IDIxLjg1MSAtNTIuOTgxIDIxLjc0IC01MS42ODggMjEuNjI1IEMtMzEuMTY0IDE5LjU4NiAtMTUuMDM1IDE0Ljk2NyAwIDAgWiAiIGZpbGw9IiNFRjlBQTYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwNiwxNjkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAgMS4zMiAwIDIgMCBDMi4zMyAyLjMxIDIuNjYgNC42MiAzIDcgQzQuNjUgNy42NiA0LjY1IDcuNjYgMTMgMTEgQzEzIDExLjMzIDEzIDExLjY2IDEzIDEyIEM1LjI1IDEyLjEyNSA1LjI1IDEyLjEyNSAzIDExIEMzLjQ0OSAxMy4yOTMgMy45MSAxNS41ODUgNC4zNzUgMTcuODc1IEM0LjYzIDE5LjE1MSA0Ljg4NSAyMC40MjcgNS4xNDggMjEuNzQyIEM2IDI1IDYgMjUgOCAyNyBDMy4zMSAyNi40MzQgLTEuMzQ1IDI1LjgxNSAtNiAyNSBDLTUuNDAyIDI1Ljg4NyAtNC44MDQgMjYuNzc0IC00LjE4OCAyNy42ODggQy0zLjgyNyAyOC4yMzQgLTMuODI3IDI4LjIzNCAtMiAzMSBDLTEuNDIzIDMxLjg0NiAtMC44NDUgMzIuNjkxIC0wLjI1IDMzLjU2MiBDMS4xNDMgMzYuMjggMS4yNTggMzcuOTg5IDEgNDEgQy0xLjM4OCAzOC42MTIgLTIuNDA2IDM2LjIwNyAtMy44MDUgMzMuMTY4IEMtNSAzMSAtNSAzMSAtNy4xMDkgMjguNjc2IEMtOS41MzIgMjUuMjQ2IC05LjQ3NCAyMy4xNiAtOS4zNzUgMTkgQy05LjM2MiAxNy44MDQgLTkuMzQ5IDE2LjYwOCAtOS4zMzYgMTUuMzc1IEMtOS4wMTggMTIuMTggLTguMzY1IDkuODg0IC03IDcgQy00LjM2IDcgLTEuNzIgNyAxIDcgQzAuNjcgNC42OSAwLjM0IDIuMzggMCAwIFogIiBmaWxsPSIjQkU2NjcwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDUsNDYxKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzIgMy42NjcgMiA2LjMzMyAyIDkgQzIuNjYgNy4zNSAzLjMyIDUuNyA0IDQgQzQuMzMgNC40OTUgNC4zMyA0LjQ5NSA2IDcgQzYuNjYgNS4wMiA3LjMyIDMuMDQgOCAxIEM4LjMzIDEgOC42NiAxIDkgMSBDOSAzLjk3IDkgNi45NCA5IDEwIEM5LjY2IDEwIDEwLjMyIDEwIDExIDEwIEMxMS4zMyAxMS42NSAxMS42NiAxMy4zIDEyIDE1IEMxMS4zNCAxNSAxMC42OCAxNSAxMCAxNSBDOS42NyAxNS44MjUgOS42NyAxNS44MjUgOCAyMCBDNS42ODggMTkuODc1IDUuNjg4IDE5Ljg3NSAzIDE5IEMxLjE4OCAxNS45MzggMS4xODggMTUuOTM4IDAgMTMgQy0wLjU3NyAxMy42ODEgLTEuMTU1IDE0LjM2MSAtMS43NSAxNS4wNjIgQy0yLjEyMSAxNS4zODIgLTIuMTIxIDE1LjM4MiAtNCAxNyBDLTYuMjUgMTYuNzUgLTYuMjUgMTYuNzUgLTggMTYgQy04LjMzIDE0LjY4IC04LjY2IDEzLjM2IC05IDEyIEMtMTAuNjUgMTIuNjYgLTEyLjMgMTMuMzIgLTE0IDE0IEMtMTQuMzMgMTIuMzUgLTE0LjY2IDEwLjcgLTE1IDkgQy0xNS40NTQgOS40OTUgLTE1LjkwOCA5Ljk5IC0xNi4zNzUgMTAuNSBDLTE4IDEyIC0xOCAxMiAtMjAgMTIgQy0xOS4zMTIgMTAuMDYyIC0xOS4zMTIgMTAuMDYyIC0xOCA4IEMtMTcuMTY3IDcuODMzIC0xNy4xNjcgNy44MzMgLTEzIDcgQy0xMS42ODggNC45MzggLTExLjY4OCA0LjkzOCAtMTEgMyBDLTkuMzUgMy4zMyAtNy43IDMuNjYgLTYgNCBDLTYuMzMgNS42NSAtNi42NiA3LjMgLTcgOSBDLTYuMzQgOC4wMSAtNS42OCA3LjAyIC01IDYgQy0zLjM2OSAzLjk2OSAtMS42ODEgMS45OTEgMCAwIFogIiBmaWxsPSIjQzA3NjgyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4OTQsMjY1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwIDEuMzIgMCAyIDAgQzAuMDk4IDUuNzA1IC02Ljk2NSA3Ljk1NyAtMTIuMDg2IDEwLjU4MiBDLTE0LjEzMSAxMS41OTkgLTE2LjE3OCAxMi42MTIgLTE4LjIyNyAxMy42MjEgQy0yNy4wOTggMTguMDMyIC0yNy4wOTggMTguMDMyIC0yOS4zMzkgMjAuNDM4IEMtMzEuNTE2IDIyLjQ4NiAtMzMuODExIDIzLjUyOSAtMzYuNTA4IDI0LjgxMiBDLTM3LjU3NiAyNS4zMzEgLTM4LjY0NSAyNS44NDkgLTM5Ljc0NiAyNi4zODMgQy00Mi4wMDUgMjcuNDY0IC00NC4yNjUgMjguNTQyIC00Ni41MjcgMjkuNjE3IEMtNDcuMDYgMjkuODc2IC00Ny4wNiAyOS44NzYgLTQ5Ljc1OCAzMS4xODggQy01MC43MzkgMzEuNjU1IC01MS43MiAzMi4xMjMgLTUyLjczMSAzMi42MDUgQy01NSAzNCAtNTUgMzQgLTU2IDM3IEMtNTguNjQgMzcuMzMgLTYxLjI4IDM3LjY2IC02NCAzOCBDLTYzLjY3IDM3LjM0IC02My4zNCAzNi42OCAtNjMgMzYgQy02My45OSAzNS4zNCAtNjQuOTggMzQuNjggLTY2IDM0IEMtNjQuMzc4IDMzLjQ3IC02Mi43NTIgMzIuOTUxIC02MS4xMjUgMzIuNDM4IEMtNjAuMjIgMzIuMTQ3IC01OS4zMTUgMzEuODU3IC01OC4zODMgMzEuNTU5IEMtNTYgMzEgLTU2IDMxIC01NCAzMiBDLTU0IDMxLjM0IC01NCAzMC42OCAtNTQgMzAgQy01My4wMSAyOS4zNCAtNTIuMDIgMjguNjggLTUxIDI4IEMtNTEuNTU3IDI4LjIxNyAtNTIuMTE0IDI4LjQzMyAtNTIuNjg4IDI4LjY1NiBDLTU4LjA1MiAzMC42MTQgLTYyLjI5OSAzMS4zMTEgLTY4IDMxIEMtNjUuODUzIDI4Ljg1MyAtNjQuOTIyIDI4LjQ1NyAtNjIgMjggQy02MS4zNCAyOC4zMyAtNjAuNjggMjguNjYgLTYwIDI5IEMtNTkuNjcgMjguMzQgLTU5LjM0IDI3LjY4IC01OSAyNyBDLTU4LjM0IDI3LjMzIC01Ny42OCAyNy42NiAtNTcgMjggQy01Ni42NyAyNy4zNCAtNTYuMzQgMjYuNjggLTU2IDI2IEMtNTMuNjk1IDI1LjM2MiAtNTEuMzg1IDI0Ljk4IC00OS4wMzEgMjQuNTYyIEMtNDguMzYxIDI0LjM3NyAtNDcuNjkxIDI0LjE5MSAtNDcgMjQgQy00Ni42NyAyMy4zNCAtNDYuMzQgMjIuNjggLTQ2IDIyIEMtNDQuMDE3IDIxLjM2MyAtNDIuMDMzIDIwLjcyNyAtNDAuMDQ3IDIwLjA5OCBDLTI5LjM1IDE2LjI0NCAtMTkuMzEyIDEwLjkwMSAtOS44MzIgNC42NjQgQy02Ljk0NSAyLjk2OCAtNC4xODggMS45ODcgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0U4QzVDNSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjk4LDIxMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMTY1IDAuMzMgMC4xNjUgMC4zMyAxIDIgQzEuOTkgMiAyLjk4IDIgNCAyIEM0IDIuNjYgNCAzLjMyIDQgNCBDNC45OSA0IDUuOTggNCA3IDQgQzcgNC42NiA3IDUuMzIgNyA2IEM3LjI5MyA2LjEyNyA3LjI5MyA2LjEyNyA4Ljc3NyA2Ljc3IEMxNC45MjcgMTAuMTc0IDE4LjgzMiAxNi40OTUgMjEgMjMgQzIxLjkwMSAyNy41NDcgMjIuMjQ3IDMyLjA1OSAyMi40NjUgMzYuNjggQzIyLjU0MyAzOC4xODIgMjIuNjIyIDM5LjY4NSAyMi43MDEgNDEuMTg4IEMyMi44MTkgNDMuNTE1IDIyLjkzNiA0NS44NDIgMjMuMDUgNDguMTY5IEMyMy43OTYgNjMuMjY4IDI1LjU5NyA3OC4wNzMgMjggOTMgQzI2IDkyIDI2IDkyIDI1LjIxOSA4OS45OCBDMjEuMTI4IDc0LjA4NCAyMC43MiA1Ny42ODcgMjAuNTE3IDQxLjM1MiBDMjAuMjc3IDMwLjExOCAxOS4yNTIgMTkuMjUyIDExIDExIEMxMC4zNCAxMi4zMiA5LjY4IDEzLjY0IDkgMTUgQzkgMTIuNjkgOSAxMC4zOCA5IDggQy0wLjIwMiA0LjIwNiAtOS41NCA0LjUxMiAtMTkuMzEyIDQuNDM4IEMtMjEuNzYyIDQuNDE0IC0yNC4yMTEgNC4zODUgLTI2LjY2IDQuMzQ2IEMtMjguMTc0IDQuMzIyIC0yOS42ODggNC4zMDcgLTMxLjIwMSA0LjMwMiBDLTM1LjIzNCA0LjI0MiAtMzguMzY2IDMuNzgyIC00MiAyIEMtNDIgMS42NyAtNDIgMS4zNCAtNDIgMSBDLTQxLjY2NiAxLjAwMyAtNDEuNjY2IDEuMDAzIC0zOS45NzUgMS4wMTYgQy0yNi42MDggMS4xMDYgLTEzLjMzMSAxLjAyNyAwIDAgWiAiIGZpbGw9IiNBODc4N0IiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMyNywxNDEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuNjYgMCAxLjMyIDAgMiBDLTAuNTQ0IDIuMDQzIC0wLjU0NCAyLjA0MyAtMy4yOTcgMi4yNjIgQy0xMy44NSAzLjIyNCAtMjIuNDcyIDUuMzg2IC0zMS44NDQgMTAuNTc0IEMtMzUuNDU0IDEyLjIwNSAtMzguOTMzIDEyLjgwOSAtNDIuODEyIDEzLjM3NSBDLTUzLjM4OCAxNS4xNDUgLTYxLjAwOSAxOS42MDQgLTY4LjMxMiAyNy41IEMtNzAuNzIyIDI5Ljc0MSAtNzIuNDk2IDMwLjg1NiAtNzUuMzc1IDMyLjMxMiBDLTgxLjc5MyAzNS43NDYgLTg2LjMzNCA0MC41MjIgLTg4LjkzOCA0Ny4zNzUgQy05Mi40MSA1OS45MjkgLTg4LjAyNiA3MC4wNzggLTgxLjk2MSA4MS4wMzEgQy03OC4wMDcgODcuMDE3IC03Mi45NTEgOTAuMjYyIC02NiA5MiBDLTY2IDkyLjMzIC02NiA5Mi42NiAtNjYgOTMgQy03Mi4wMzMgOTIuODkyIC03NS41MDIgOTEuNzQzIC03OS45MDYgODcuNTc0IEMtODguNTg4IDc2LjkgLTkyLjk2NiA2NS43NzUgLTkyLjIxOCA1Mi4wNiBDLTkxLjQ2OSA0NC45NzcgLTg4LjQzMyAzOC44OTMgLTgzLjI1IDM0LjA2MiBDLTc5Ljc5MyAzMS4zNTkgLTc2LjA5MiAyOS4zODcgLTcyLjIwNyAyNy4zNzUgQy02OS43NzIgMjUuODU4IC02OC4xMjEgMjQuMTc2IC02Ni4xODggMjIuMDYyIEMtNTguODggMTQuNDU0IC01MC4yNTkgMTEuNzg2IC00MC4wOCAxMC4yNTUgQy0zNS4wNzMgOS40MiAtMzEuMDIzIDcuODM1IC0yNi41NjIgNS40MzggQy0xNy40NTUgMC41NTQgLTEwLjI2MyAtMC4zNDUgMCAwIFogIiBmaWxsPSIjQjQ4Mjg2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MzcsMjA0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzIuMzA3IDEzLjYyMSAyLjE1MSAyNS4yNjUgLTQuNDM4IDM2LjQzOCBDLTQuOTUzIDM2Ljk1MyAtNS40NjkgMzcuNDY5IC02IDM4IEMtNy4zMiAzOCAtOC42NCAzOCAtMTAgMzggQy04Ljg3MiAzMy44OTEgLTcuNjY1IDI5LjkyNCAtNiAyNiBDLTYuNjYgMjUuMzQgLTcuMzIgMjQuNjggLTggMjQgQy04LjMxNSAyNC42MzggLTguNjI5IDI1LjI3NiAtOC45NTMgMjUuOTM0IEMtOS4zODEgMjYuNzYgLTkuODA5IDI3LjU4NiAtMTAuMjUgMjguNDM4IEMtMTAuNDU5IDI4Ljg0OSAtMTAuNDU5IDI4Ljg0OSAtMTEuNTE2IDMwLjkzNCBDLTEzIDMzIC0xMyAzMyAtMTUuMTcyIDMzLjc4NSBDLTE1LjQ3NCAzMy44MjEgLTE1LjQ3NCAzMy44MjEgLTE3IDM0IEMtMTYuNTA0IDMzLjIxIC0xNi4wMDcgMzIuNDIgLTE1LjQ5NiAzMS42MDUgQy0xMC43MzggMjMuNzA2IC03LjIyMyAxNS44NzUgLTQuMjYgNy4xMzUgQy00LjEyNSA2Ljc0NCAtNC4xMjUgNi43NDQgLTMuNDQ1IDQuNzYyIEMtMy4yMTMgNC4wNiAtMi45ODIgMy4zNTggLTIuNzQzIDIuNjM1IEMtMiAxIC0yIDEgMCAwIFogIiBmaWxsPSIjRTg5NTlGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MzQsMTQ4KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuNzQ2IDcuODY1IC0xLjU4NSAxMi41NzQgLTYgMTkgQy02LjQ2NyAxOS43MzcgLTYuOTMzIDIwLjQ3NSAtNy40MTQgMjEuMjM0IEMtMTEuOTc4IDI4LjAxNiAtMTcuODQ2IDMxLjEyMyAtMjUuNTYyIDMzLjQzOCBDLTI5LjgzNSAzNC43MzMgLTMyLjcxMyAzNi44OTYgLTM2LjE4NCAzOS42NDEgQy00MS4yMzYgNDMuNDIyIC00Ny4wMjIgNDMuMzQzIC01My4wOTggNDMuNjU2IEMtNTYuMDU4IDQ0LjAwNyAtNTguMjY2IDQ0Ljg1NyAtNjEgNDYgQy02NC4zMTMgNDYuMTI1IC02NC4zMTMgNDYuMTI1IC02NyA0NiBDLTYxLjI0MiA0Mi4xNjEgLTU2LjMyNyA0MC44OTUgLTQ5LjUgNDAuNTYyIEMtNDMuNzU0IDQwLjIzNiAtMzkuOCAzOS4xMjUgLTM1IDM2IEMtMzQuMTc1IDM1LjUyNiAtMzMuMzUgMzUuMDUxIC0zMi41IDM0LjU2MiBDLTMxIDMzIC0zMSAzMyAtMzEgMzAuNjg4IEMtMzEgMjYuODg4IC0yOS4xNjIgMjUuMDUzIC0yNyAyMiBDLTI2LjI4NCAyMC4zNTQgLTI1LjU5NyAxOC42OTMgLTI1IDE3IEMtMjQuMzQgMTcuNjYgLTIzLjY4IDE4LjMyIC0yMyAxOSBDLTIxLjM1IDE3LjAyIC0xOS43IDE1LjA0IC0xOCAxMyBDLTE3LjM0IDEzLjMzIC0xNi42OCAxMy42NiAtMTYgMTQgQy0xNi4zMyAxNC45OSAtMTYuNjYgMTUuOTggLTE3IDE3IEMtMTYuMDEgMTYuNjcgLTE1LjAyIDE2LjM0IC0xNCAxNiBDLTE1LjU2MSAxOS44MzEgLTE4LjEwOCAyMi4xMDggLTIxIDI1IEMtMjEuMTY1IDI1LjQ5NSAtMjEuMTY1IDI1LjQ5NSAtMjIgMjggQy0yMi4zMyAyOC4xNjUgLTIyLjMzIDI4LjE2NSAtMjQgMjkgQy0xOC41NjUgMjguODY0IC0xNS43MDggMjYuNjQ5IC0xMS44ODcgMjMuMDkgQy04Ljg2MSAxOS43MzggLTYuOTQ2IDE2LjA0NiAtNSAxMiBDLTQuODA5IDExLjYzNSAtNC44MDkgMTEuNjM1IC0zLjg0NCA5Ljc4OSBDLTIuMTUgNi41MzQgLTAuNzk1IDMuNTk5IDAgMCBaICIgZmlsbD0iI0QyOUQ5RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjI5LDI2MykiLz4NCjxwYXRoIGQ9Ik0wIDAgQy01LjI3NCA1LjI3NCAtNS4yNzQgNS4yNzQgLTguOTM4IDYuNjI1IEMtOS42MjcgNi44ODUgLTEwLjMxNyA3LjE0NiAtMTEuMDI3IDcuNDE0IEMtMTMgOCAtMTMgOCAtMTYgOCBDLTE0LjY4IDguNjYgLTEzLjM2IDkuMzIgLTEyIDEwIEMtMTIgMTAuNjYgLTEyIDExLjMyIC0xMiAxMiBDLTE3LjAzNSAxMy40NTEgLTE5Ljg3IDE0LjAyNiAtMjUgMTMgQy0yNS4xOTIgMTMuMjA0IC0yNS4xOTIgMTMuMjA0IC0yNi4xNjIgMTQuMjM4IEMtMjguODg3IDE2Ljg1MSAtMzIuMjAyIDE4LjE4OSAtMzUuNTkgMTkuNzU4IEMtMzYuMzMxIDIwLjEwNiAtMzcuMDcyIDIwLjQ1NSAtMzcuODM1IDIwLjgxNCBDLTM5LjQgMjEuNTQ4IC00MC45NjYgMjIuMjc5IC00Mi41MzMgMjMuMDA3IEMtNDQuOTI5IDI0LjEyMSAtNDcuMzE5IDI1LjI0NSAtNDkuNzA5IDI2LjM3MSBDLTUxLjIzMSAyNy4wODQgLTUyLjc1NCAyNy43OTYgLTU0LjI3NyAyOC41MDggQy01NC45OTEgMjguODQzIC01NS43MDUgMjkuMTc5IC01Ni40NCAyOS41MjQgQy01OS42MDIgMzAuOTg4IC02Mi42MDQgMzIuMjI5IC02NiAzMyBDLTY2IDMyLjM0IC02NiAzMS42OCAtNjYgMzEgQy02Mi41ODQgMjkuMDQgLTU5LjE2NyAyNy4wODIgLTU1Ljc1IDI1LjEyNSBDLTU0Ljc4MiAyNC41NjkgLTUzLjgxNCAyNC4wMTQgLTUyLjgxNiAyMy40NDEgQy01Mi4zNDkgMjMuMTc0IC01Mi4zNDkgMjMuMTc0IC00OS45ODQgMjEuODIgQy00OS4xMjYgMjEuMzI4IC00OC4yNjcgMjAuODM2IC00Ny4zODIgMjAuMzI5IEMtNDEuNDE1IDE3IC00MS40MTUgMTcgLTM5IDE3IEMtMzYuMjM4IDE1LjEgLTMzLjU5MiAxMy4wNjggLTMwLjkyMiAxMS4wNDMgQy0yNS43NDkgNy40MjYgLTIwLjM1OCA1LjMyNyAtMTQuMzc1IDMuNDM4IEMtNy40MjkgMS4yMjkgLTcuNDI5IDEuMjI5IC00LjcyNyAtMC4yMTUgQy0zIC0xIC0zIC0xIDAgMCBaICIgZmlsbD0iI0VFRDRENSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQwLDIwNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMTY1IDAuNDk1IDAuMTY1IDAuNDk1IDEgMyBDMC41MjYgMy42MTkgMC4wNTEgNC4yMzggLTAuNDM4IDQuODc1IEMtMiA3IC0yIDcgLTEuNzk3IDkuMzk4IEMtMiAxMiAtMiAxMiAtNC4wODIgMTMuOTg0IEMtNC41MzMgMTQuMjc2IC00LjUzMyAxNC4yNzYgLTYuODEyIDE1Ljc1IEMtNy43MDYgMTYuMzQzIC04LjU5OSAxNi45MzYgLTkuNTIgMTcuNTQ3IEMtMTQuMzg3IDIwLjM5OCAtMTguOTY4IDIwLjI3NSAtMjQuNDggMjAuNTIzIEMtMjcuNDExIDIwLjkyIC0yOS4xODggMjEuNDExIC0zMS44MzIgMjIuNTI3IEMtMzYuNDIxIDI0LjM2OCAtNDAuNjEyIDI0LjM0MyAtNDUuNSAyNC4xODggQy00Ni4zMjIgMjQuMTc0IC00Ny4xNDUgMjQuMTYgLTQ3Ljk5MiAyNC4xNDYgQy00OS45OTUgMjQuMTEyIC01MS45OTggMjQuMDU4IC01NCAyNCBDLTU0IDIzLjM0IC01NCAyMi42OCAtNTQgMjIgQy01NC41MTYgMjEuNTQ2IC01NS4wMzEgMjEuMDkyIC01NS41NjIgMjAuNjI1IEMtNTYuMDM3IDIwLjA4OSAtNTYuNTExIDE5LjU1MyAtNTcgMTkgQy01Ni42ODggMTYuODEyIC01Ni42ODggMTYuODEyIC01NiAxNSBDLTU1LjAxIDE1LjMzIC01NC4wMiAxNS42NiAtNTMgMTYgQy01MyAxNi42NiAtNTMgMTcuMzIgLTUzIDE4IEMtNTIuMzQgMTggLTUxLjY4IDE4IC01MSAxOCBDLTUwLjY3IDE4LjY2IC01MC4zNCAxOS4zMiAtNTAgMjAgQy00Ny44OTYgMTkuODU5IC00NS43OTEgMTkuNzEyIC00My42ODggMTkuNTYyIEMtNDMuMTAyIDE5LjUyMiAtNDMuMTAyIDE5LjUyMiAtNDAuMTM3IDE5LjMxNiBDLTM3IDE5IC0zNyAxOSAtMzQgMTggQy0zMS43NzQgMTcuNzc1IC0yOS41NDQgMTcuNTkyIC0yNy4zMTIgMTcuNDM4IEMtMjYuNzIzIDE3LjM5NiAtMjYuNzIzIDE3LjM5NiAtMjMuNzM4IDE3LjE4NCBDLTIyLjgzNSAxNy4xMjMgLTIxLjkzMSAxNy4wNjIgLTIxIDE3IEMtMjIuOTggMTYuMzQgLTI0Ljk2IDE1LjY4IC0yNyAxNSBDLTI1LjQzOCAxMy45MzggLTI1LjQzOCAxMy45MzggLTIzIDEzIEMtMjEuOTQ4IDEzLjIwNiAtMjAuODk2IDEzLjQxMyAtMTkuODEyIDEzLjYyNSBDLTE0LjY5MSAxNC4xMjkgLTExLjI4MSAxMi43ODUgLTcgMTAgQy00LjYyNSA3IC00LjYyNSA3IC0zIDQgQy0yLjAxMSAyLjY1OCAtMS4wMTYgMS4zMjEgMCAwIFogIiBmaWxsPSIjRDhBNUE2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMDEsMjg0KSIvPg0KPHBhdGggZD0iTTAgMCBDNS4yOCAwLjMzIDEwLjU2IDAuNjYgMTYgMSBDMTAuODI4IDcuMjA3IDguMzQ3IDkuMzQgMC42MjUgMTAuMjkzIEMtMC44ODggMTAuNDI1IC0yLjQwNCAxMC41MjggLTMuOTIyIDEwLjU5NCBDLTYgMTEgLTYgMTEgLTcuOTM4IDEyLjQ4OCBDLTEwLjQ2NiAxNC4zNDIgLTEyLjE0OSAxNC40ODQgLTE1LjI1IDE0LjY4OCBDLTE2LjE0MiAxNC43NTMgLTE3LjAzNCAxNC44MTkgLTE3Ljk1MyAxNC44ODcgQy0xOC42MjkgMTQuOTI0IC0xOS4zMDQgMTQuOTYxIC0yMCAxNSBDLTIzIDEwLjI1IC0yMyAxMC4yNSAtMjMgOCBDLTE1LjEzNyA0LjUzMyAtOC41NzEgMy40NjIgMCA0IEMwIDIuNjggMCAxLjM2IDAgMCBaICIgZmlsbD0iI0RCOUY5RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTEzLDIwOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuNjUgMC4zMyAzLjMgMC42NiA1IDEgQzUgMS42NiA1IDIuMzIgNSAzIEM0LjI1OSAzLjM2NiAzLjUxOCAzLjczMiAyLjc1NCA0LjEwOSBDLTEwLjg4NyAxMS4xMjIgLTIyLjk2MSAyMC4xODMgLTM0Ljc2NCAyOS45MjMgQy01MS4xODMgNDMuNDMgLTY4LjIwOCA1Ni44NjQgLTg4IDY1IEMtODguODI0IDY1LjM0IC04OS42NDcgNjUuNjgxIC05MC40OTYgNjYuMDMxIEMtOTUuODE2IDY4LjAyMyAtMTAwLjMzMiA2OC4yNyAtMTA2IDY4IEMtMTAyLjgxMiA2NS44NzUgLTEwMC43MzUgNjUuNDk4IC05NyA2NSBDLTk2LjY3IDY0LjAxIC05Ni4zNCA2My4wMiAtOTYgNjIgQy05NS4zNCA2MiAtOTQuNjggNjIgLTk0IDYyIEMtOTQgNjIuNjYgLTk0IDYzLjMyIC05NCA2NCBDLTcyLjg4NiA1Ni43MDUgLTU1Ljk4IDQzLjU0MSAtMzguNzg1IDI5LjYyNCBDLTMzLjQ5NSAyNS4zNTYgLTI4LjExMSAyMS4yMjEgLTIyLjY4OCAxNy4xMjUgQy0yMS44NzUgMTYuNTA2IC0yMS4wNjMgMTUuODg4IC0yMC4yMjcgMTUuMjUgQy01LjI1MSA0IC01LjI1MSA0IC0xIDQgQy0wLjY3IDIuNjggLTAuMzQgMS4zNiAwIDAgWiAiIGZpbGw9IiNBOTc5N0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc4OCw3OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC4zMyAxLjMyIDAuNjYgMiAxIEMxLjk2IDIwLjY4NSAxLjk2IDIwLjY4NSAtMy41MjcgMjcuOTkyIEMtNS4xNjMgMzAuMjIyIC02LjA2NSAzMi40MDggLTcgMzUgQy03LjY4OCAzMy4zNzUgLTcuNjg4IDMzLjM3NSAtOCAzMSBDLTcuMDM0IDI4Ljk4MyAtNi4wMzMgMjYuOTgzIC01IDI1IEMtNSAyMy42OCAtNSAyMi4zNiAtNSAyMSBDLTUuNjYgMjAuNjcgLTYuMzIgMjAuMzQgLTcgMjAgQy03LjMzIDIwLjk5IC03LjY2IDIxLjk4IC04IDIzIEMtMTYuMjY0IDI2LjgzNyAtMjUuMDQ0IDI2LjcwMiAtMzQgMjcgQy0zNCAyNi42NyAtMzQgMjYuMzQgLTM0IDI2IEMtMjYuNzQgMjQuNjggLTE5LjQ4IDIzLjM2IC0xMiAyMiBDLTEwLjczNyAxOC4yMTEgLTkuNTEyIDE0LjQ0OSAtOC4zNzUgMTAuNjI1IEMtOC4xMTUgOS43NTEgLTcuODU0IDguODc3IC03LjU4NiA3Ljk3NyBDLTcuMzkzIDcuMzI0IC03LjE5OSA2LjY3MiAtNyA2IEMtNy45OSA1LjY3IC04Ljk4IDUuMzQgLTEwIDUgQy04LjM4IDQuMTM2IC02Ljc1NCAzLjI4NCAtNS4xMjUgMi40MzggQy00LjIyIDEuOTYyIC0zLjMxNSAxLjQ4NiAtMi4zODMgMC45OTYgQy0xLjU5NiAwLjY2NyAtMC44MSAwLjMzOSAwIDAgWiAiIGZpbGw9IiNDNjZCNzUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUzNiw0NjYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAgMS4zMiAwIDIgMCBDMi4zMTggMS43NyAyLjYyOSAzLjU0MSAyLjkzOCA1LjMxMiBDMy4xMTIgNi4yOTkgMy4yODYgNy4yODUgMy40NjUgOC4zMDEgQzQuODIzIDE3LjY4OCA1LjE1NyAyNi45NiA1LjEyNSAzNi40MzggQzUuMTI5IDM3LjU5NCA1LjEzMyAzOC43NTEgNS4xMzcgMzkuOTQzIEM1LjEzNSA0MS4wNTQgNS4xMzQgNDIuMTY0IDUuMTMzIDQzLjMwOSBDNS4xMzIgNDQuMzA3IDUuMTMxIDQ1LjMwNSA1LjEyOSA0Ni4zMzQgQzUuMDE0IDQ4LjcxNiA0LjY4MSA1MC43MjMgNCA1MyBDNC42NiA1My4zMyA1LjMyIDUzLjY2IDYgNTQgQzUuNTg3IDU1LjIxNyA1LjE3NSA1Ni40MzQgNC43NSA1Ny42ODggQzMuNDI0IDYxLjY3NyAyLjEzNSA2NS42NzcgMC44NzUgNjkuNjg4IEMwLjcwOSA3MC4yMTUgMC43MDkgNzAuMjE1IC0wLjEzMyA3Mi44ODcgQy0yLjI5NiA4MC42NTEgLTIuNzI4IDg4LjEzIC0xIDk2IEMtMC4wOTQgMTAyLjE0NyAwLjEyNiAxMDguMjk3IDAuMTg4IDExNC41IEMwLjIgMTE1LjIwNyAwLjIxMyAxMTUuOTE0IDAuMjI3IDExNi42NDIgQzAuMjMgMTE4LjQyOSAwLjEyMyAxMjAuMjE3IDAgMTIyIEMtMC4zMyAxMjIuMzMgLTAuMzMgMTIyLjMzIC0yIDEyNCBDLTIuMDIgMTIzLjM5NiAtMi4wNCAxMjIuNzkzIC0yLjA2IDEyMi4xNzEgQy0yLjc4OSAxMDEuMDMzIC0yLjc4OSAxMDEuMDMzIC00LjU5OCA5Mi43MyBDLTUuODQyIDg0LjI4MyAtNC4yODEgNzcuMDQ5IC0yLjA2MiA2OC44NzUgQy0xLjUwOCA2Ni43OSAtMC45NTggNjQuNzA0IC0wLjQxIDYyLjYxNyBDLTAuMTY0IDYxLjcwNiAwLjA4MiA2MC43OTQgMC4zMzYgNTkuODU1IEMyLjIyMiA1MS43NDkgMi4xOTIgNDMuNzc2IDIuMTg4IDM1LjUgQzIuMTg4IDM1LjE2NSAyLjE4OCAzNS4xNjUgMi4xOSAzMy40NjkgQzIuMTg5IDI0Ljc2OSAxLjkzNyAxNi4zMDUgMC40MzggNy43MTUgQzAuMDE1IDUuMDkgLTAuMDc4IDIuNjUzIDAgMCBaICIgZmlsbD0iI0E0NTM1RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDc5LDMwNikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEgMyAxIDMgMC4wNjIgNS4xODggQy0wLjI4OCA1Ljc4NiAtMC42MzkgNi4zODQgLTEgNyBDLTAuMDEgNi42NyAwLjk4IDYuMzQgMiA2IEMxLjY5MSA2LjQ5NSAxLjM4MSA2Ljk5IDEuMDYyIDcuNSBDMC4wMTUgOS45NjUgLTAuMTE5IDExLjQzOCAtMC4yNSAxNC4wNjIgQy0wLjQ2NSAxNi4xNzIgLTAuNDY1IDE2LjE3MiAtMSAxOCBDLTMuODEyIDE5LjgxMiAtMy44MTIgMTkuODEyIC03IDIxIEMtOC4zNTkgMjEuOTY1IC05LjcwMyAyMi45NTMgLTExIDI0IEMtMTEgMjMuMzQgLTExIDIyLjY4IC0xMSAyMiBDLTEyLjA3MiAyMi41MTYgLTEzLjE0NSAyMy4wMzEgLTE0LjI1IDIzLjU2MiBDLTE3LjI1MyAyNS4wMDYgLTE4LjgzMiAyNS4wNTggLTIyIDI0IEMtMjEuMzc0IDIzLjcyMyAtMjAuNzQ3IDIzLjQ0NiAtMjAuMTAyIDIzLjE2IEMtMTkuMjg0IDIyLjc5OCAtMTguNDY3IDIyLjQzNiAtMTcuNjI1IDIyLjA2MiBDLTE2LjgxMyAyMS43MDMgLTE2LjAwMSAyMS4zNDMgLTE1LjE2NCAyMC45NzMgQy0xMS4wNTUgMTkuMTI2IC0xMS4wNTUgMTkuMTI2IC05Ljg3NSAxNi40MzggQy05LjU4NiAxNS42MzMgLTkuMjk4IDE0LjgyOSAtOSAxNCBDLTkuMzkzIDE0LjE4IC05LjM5MyAxNC4xOCAtMTEuMzc5IDE1LjA5NCBDLTIxLjgxNCAxOS43MDMgLTIxLjgxNCAxOS43MDMgLTI4IDE5IEMtMjUuNTY2IDE3LjM3NyAtMjMuNjg3IDE2LjM4MyAtMjEgMTUuMzc1IEMtMjAuMzE5IDE1LjExNSAtMTkuNjM5IDE0Ljg1NCAtMTguOTM4IDE0LjU4NiBDLTE3IDE0IC0xNyAxNCAtMTQgMTQgQy0xNC4yMDYgMTMuMTM0IC0xNC40MTMgMTIuMjY3IC0xNC42MjUgMTEuMzc1IEMtMTQgOCAtMTQgOCAtMTEuOTE0IDYuMzM2IEMtOS4zMTYgNC43ODkgLTYuNzAxIDMuMzU5IC00IDIgQy0zLjYxNiAxLjgwNyAtMy42MTYgMS44MDcgLTEuNjcyIDAuODI4IEMtMS4xMiAwLjU1NSAtMC41NjggMC4yODIgMCAwIFogIiBmaWxsPSIjQzA2NzcyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1NDEsNDM2KSIvPg0KPHBhdGggZD0iTTAgMCBDNC40NzcgMS4zNjggNi4xOSAzLjM0OCA5IDcgQzkuOTkgNy4zMyAxMC45OCA3LjY2IDEyIDggQzEzLjYwMSAxMC4xMiAxNS4wMzQgMTIuMTkzIDE2LjQzOCAxNC40MzggQzE2LjgzNyAxNS4wNzMgMTcuMjM3IDE1LjcwOSAxNy42NDggMTYuMzY1IEMyMy4wMjQgMjUuMTAxIDI2LjQ5OCAzMy41MDUgMjYgNDQgQzI1LjM0IDQ0LjY2IDI0LjY4IDQ1LjMyIDI0IDQ2IEMyMy42NyA0NS4wMSAyMy4zNCA0NC4wMiAyMyA0MyBDMjIuMDEgNDMgMjEuMDIgNDMgMjAgNDMgQzE5LjY4NyA0MS42MDQgMTkuMzc0IDQwLjIwOCAxOS4wNjIgMzguODEyIEMxOC44ODggMzguMDM1IDE4LjcxNCAzNy4yNTggMTguNTM1IDM2LjQ1NyBDMTguMTgyIDM0LjgzNyAxNy44ODQgMzMuMjAzIDE3LjY0NSAzMS41NjIgQzE2LjgzNSAyOC4zNDUgMTUuMzc0IDI2LjAwMyAxMy42MjUgMjMuMTg4IEMxMS41NDcgMTkuNzUgOS43IDE2LjU4NSA4LjUgMTIuNzUgQzcuMTE1IDguNTQxIDQuNDMzIDUuNzQ4IDEuNDI2IDIuNTY2IEMwIDEgMCAxIDAgMCBaICIgZmlsbD0iI0U0OThBMSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODk2LDc5KSIvPg0KPHBhdGggZD0iTTAgMCBDLTIuODczIDMuMjA5IC01LjIxIDQuNjkyIC05LjI1IDYuMTI1IEMtMjYuNDc2IDEyLjk4NiAtNDAuOTMgMjUuNDIyIC01NC44NzkgMzcuMzQgQy01OS41MjMgNDEuMzA2IC02NC4yMzMgNDUuMTgzIC02OSA0OSBDLTY5LjkwOSA0OS43NCAtNzAuODE4IDUwLjQ4IC03MS43NTQgNTEuMjQyIEMtOTEuNzkyIDY3IC05MS43OTIgNjcgLTEwMCA2NyBDLTEwMCA2Ni4zNCAtMTAwIDY1LjY4IC0xMDAgNjUgQy05OS41NCA2NC43NjkgLTk5LjU0IDY0Ljc2OSAtOTcuMjExIDYzLjYwMiBDLTgyLjMwMyA1NS45NzkgLTY5LjM1OSA0Ni4yNTggLTU2LjgwNSAzNS4xOTEgQy00Ny45NzggMjcuNDM5IC0zOC43NDMgMjAuNTYxIC0yOSAxNCBDLTI4LjM1NCAxMy41NjUgLTI3LjcwOSAxMy4xMyAtMjcuMDQzIDEyLjY4MiBDLTcuNDc2IC0wLjQwNyAtNy40NzYgLTAuNDA3IDAgMCBaICIgZmlsbD0iI0I3NjI2RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODA2LDYyKSIvPg0KPHBhdGggZD0iTTAgMCBDMi4xMDQgMi4xMDQgMi40OTIgMy4wNjYgMy4zNCA1LjgzMiBDMTEuMTYgMzAuMjY5IDI0LjUyIDUwLjY3MSAzOS4xODggNzEuNTQ3IEM0Ni44MzEgODIuNDQxIDU0Ljc4MSA5My45MSA1OCAxMDcgQzU3LjU1OSAxMDkuMjM4IDU3LjU1OSAxMDkuMjM4IDU3IDExMSBDNTYuODA0IDExMC40NjQgNTYuNjA4IDEwOS45MjggNTYuNDA2IDEwOS4zNzUgQzUwLjgxNiA5NC43MjQgNDMuMjY1IDgxLjc5IDM0LjE4IDY5LjA0MyBDMjIuMDk5IDUyLjA4MiAxMS4wNzQgMzUuMDE4IDMuNTYyIDE1LjUgQzMuMzE1IDE0Ljg2NiAzLjA2OCAxNC4yMzIgMi44MTMgMTMuNTc4IEMxLjEzOCA5LjAyNyAwLjQ2MSA0Ljc5MiAwIDAgWiAiIGZpbGw9IiNBNDdCODAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM1NSwyMzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjQ2NCAwLjUxNiAyLjkyOSAxLjAzMSA0LjM5NSAxLjU0MyBDMjkuNjI5IDEwLjYxNiA0OS40NzMgMjcuMTQ4IDY5IDQ1IEM2NC44MzEgNDUgNjQuMDA5IDQzLjM0MiA2MS4wNjIgNDAuNDM4IEM0OS41NjUgMjkuNDg4IDM2LjIyOSAxOS4xMDUgMjIgMTIgQzIxLjM0OSAxMS42NzUgMjAuNjk4IDExLjM0OSAyMC4wMjcgMTEuMDE0IEMxLjQ5IDEuODk0IC0xNi4wNTYgLTAuOTIzIC0zNi41NjIgLTEuNTYyIEMtMzcuMjEgLTEuNTg0IC0zNy4yMSAtMS41ODQgLTQwLjQ4NiAtMS42OTMgQy00My42NTcgLTEuNzk5IC00Ni44MjkgLTEuOTAxIC01MCAtMiBDLTUwIC0yLjMzIC01MCAtMi42NiAtNTAgLTMgQy0zNC43ODYgLTYuNTI3IC0xNC40NjcgLTUuNTkyIDAgMCBaICIgZmlsbD0iI0JCNkE3MiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTY3LDU1KSIvPg0KPHBhdGggZD0iTTAgMCBDMS41MDYgMS45NjQgMi44OTEgMy43ODMgNCA2IEM0LjY2IDQuNjggNS4zMiAzLjM2IDYgMiBDNi43NDMgMi45NDkgNy40ODUgMy44OTcgOC4yNSA0Ljg3NSBDOS44OTUgNi44NzQgMTAuODMxIDcuOTE4IDEzLjE4OCA5LjA2MiBDMTUgMTAgMTUgMTAgMTYuMzEyIDEyLjQzOCBDMTcgMTUgMTcgMTUgMTYgMTggQzE1LjAxIDE1LjY5IDE0LjAyIDEzLjM4IDEzIDExIEMxMi43NTIgMTEuODA0IDEyLjUwNSAxMi42MDkgMTIuMjUgMTMuNDM4IEMxMSAxNiAxMSAxNiA5IDE2Ljg3NSBDNyAxNyA3IDE3IDUgMTYgQzQuNjcgMTYuODI1IDQuNjcgMTYuODI1IDMgMjEgQy0wLjczNSAyMC41MDIgLTIuODEyIDIwLjEyNSAtNiAxOCBDLTYuMzMgMTguNjYgLTYuNjYgMTkuMzIgLTcgMjAgQy03LjUzMSAxOC4wNjUgLTguMDQ5IDE2LjEyNyAtOC41NjIgMTQuMTg4IEMtOC44NTMgMTMuMTA5IC05LjE0MyAxMi4wMyAtOS40NDEgMTAuOTE4IEMtMTAgOCAtMTAgOCAtOSA1IEMtOC4wMSA1IC03LjAyIDUgLTYgNSBDLTUuNjcgNS45OSAtNS4zNCA2Ljk4IC01IDggQy00LjM0IDcuNjcgLTMuNjggNy4zNCAtMyA3IEMtMC41ODMgMTEuMjI5IDAuMzQ4IDE0LjEyMyAwIDE5IEMwLjY2IDE5IDEuMzIgMTkgMiAxOSBDMi4yNDggMTIuNDI5IDEuMzI0IDYuNDMgMCAwIFogIiBmaWxsPSIjQkM3Qzg2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3OCwyNjApIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjMgMC4zMyA2LjYgMC42NiAxMCAxIEM5LjUyMSA1LjcxNCA5LjAzMiA5LjY2NiA3IDE0IEM2LjAxIDEzLjY3IDUuMDIgMTMuMzQgNCAxMyBDMy45MzkgMTQuMDcxIDMuODc5IDE1LjE0MiAzLjgxNiAxNi4yNDYgQzMuNzMyIDE3LjY0MyAzLjY0NyAxOS4wNCAzLjU2MiAyMC40MzggQzMuNTIzIDIxLjE0NSAzLjQ4NCAyMS44NTIgMy40NDMgMjIuNTggQzMuMTEzIDI3Ljg4NyAzLjExMyAyNy44ODcgMiAyOSBDMy4zMiAzMC4zMiA0LjY0IDMxLjY0IDYgMzMgQzUuMjE2IDMyLjgxNCA0LjQzMyAzMi42MjkgMy42MjUgMzIuNDM4IEMxIDMyIDEgMzIgLTEgMzMgQy00LjMyOCAyNi43MTUgLTUuNDUyIDIyLjExMyAtNSAxNSBDLTQuMzQgMTQuNjcgLTMuNjggMTQuMzQgLTMgMTQgQy0wLjg3NSAxNC45MzggLTAuODc1IDE0LjkzOCAxIDE2IEMwLjUwMiAxMi4yNjUgMC4xMjUgMTAuMTg4IC0yIDcgQy0xLjY3OSA0LjM2NiAtMS4xODYgMi4zNzMgMCAwIFogIiBmaWxsPSIjRDY5ODk5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NSwyMjcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMi42MDkgMTEuODcyIDMuMzg0IDIzLjU4OSAzLjYyNSAzNS41NjIgQzMuNjYzIDM3LjE3MSAzLjcwMiAzOC43OCAzLjc0MiA0MC4zODkgQzMuODM2IDQ0LjI1OSAzLjkyMSA0OC4xMjkgNCA1MiBDMTAuOTA0IDU0LjMwMSAxNS44IDUyLjU5MSAyMi4zNTIgNDkuOTczIEMyOC4yODcgNDcuNzkzIDM0LjAwNSA0Ny44MTcgNDAuMjUgNDcuODEyIEM0MS4xNTQgNDcuOCA0Mi4wNTcgNDcuNzg4IDQyLjk4OCA0Ny43NzUgQzQ4Ljk2MiA0Ny43NjIgNTQuMjE0IDQ4LjUwNiA2MCA1MCBDNjAgNTAuMzMgNjAgNTAuNjYgNjAgNTEgQzU5LjE2OSA1MC45OSA1OC4zMzcgNTAuOTc5IDU3LjQ4MSA1MC45NjggQzU0LjM1NSA1MC45MzQgNTEuMjMgNTAuOTA5IDQ4LjEwNCA1MC44OSBDNDYuMTAzIDUwLjg3NSA0NC4xMDEgNTAuODUgNDIuMSA1MC44MjQgQzMzLjYwMSA1MC43ODEgMjYuMjczIDUxLjA1MSAxOC40MzggNTQuNjI1IEMxNC4wOTMgNTYuMzYzIDExLjY1MyA1Ni41MjUgNyA1NiBDMy43OTUgNTQuMTg4IDIuMzkyIDUyLjg2OSAwLjg3OSA0OS41MTcgQy0wLjMxMyA0NC43NDkgLTAuMjQ3IDQwLjI0NiAtMC4xOTUgMzUuMzUyIEMtMC4xOTIgMzQuMzM5IC0wLjE5IDMzLjMyNyAtMC4xODcgMzIuMjgzIEMtMC4xNzYgMjkuMDY0IC0wLjE1IDI1Ljg0NCAtMC4xMjUgMjIuNjI1IEMtMC4xMTUgMjAuNDM2IC0wLjEwNiAxOC4yNDcgLTAuMDk4IDE2LjA1OSBDLTAuMDc2IDEwLjcwNiAtMC4wNDIgNS4zNTMgMCAwIFogIiBmaWxsPSIjQUY4MTg0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDMsNTkyKSIvPg0KPHBhdGggZD0iTTAgMCBDMC40NyAwLjAwOSAwLjQ3IDAuMDA5IDIuODQ4IDAuMDU1IEMzLjUzNyAwLjA3OCA0LjIyNyAwLjEwMSA0LjkzOCAwLjEyNSBDNC45MzggMC40NTUgNC45MzggMC43ODUgNC45MzggMS4xMjUgQzQuMTc4IDEuMjc1IDMuNDE5IDEuNDI2IDIuNjM3IDEuNTgxIEMtMzkuMTk1IDkuOTU1IC03MC42OTMgMjYuMDYgLTk5LjA2MiA1OC4xMjUgQy05OS4wNjIgNTIuNjAxIC05My43MTMgNDguOTUyIC05MC4wNjIgNDUuMTI1IEMtODkuNjA4IDQ0LjYzOCAtODkuMTUzIDQ0LjE1IC04OC42ODQgNDMuNjQ4IEMtNjcuODU5IDIxLjM4NCAtMzEuNDgyIC0wLjc5NyAwIDAgWiAiIGZpbGw9IiNCMjc4N0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ2Mi4wNjI1LDE5Ljg3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMi4zMSAwIDQuNjIgMCA3IEMwLjc2MyA3IDEuNTI2IDcgMi4zMTIgNyBDNC4yMDggNyA2LjEwNCA3IDggNyBDOS4zMjkgMTIuOTE4IDguNjY1IDE1Ljc3NyA2IDIxIEM1LjM0IDIwLjM0IDQuNjggMTkuNjggNCAxOSBDMy42NyAxOS44MjUgMy42NyAxOS44MjUgMiAyNCBDMS4zNCAyMy42NyAwLjY4IDIzLjM0IDAgMjMgQzAuMTg2IDIxLjg4NiAwLjM3MSAyMC43NzIgMC41NjIgMTkuNjI1IEMxIDE2IDEgMTYgMCAxNCBDLTIuNDAxIDE2Ljg4MSAtNC40NzMgMTkuNTY0IC02IDIzIEMtNi45OSAyMi4zNCAtNy45OCAyMS42OCAtOSAyMSBDLTguMzQgMjEgLTcuNjggMjEgLTcgMjEgQy03Ljk5OCAxOC4wMDcgLTguNzUyIDE3LjA1MiAtMTEgMTUgQy00LjE1NSAwIC00LjE1NSAwIDAgMCBaICIgZmlsbD0iI0JDNkI3OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODk0LDI1MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjIxNyA5LjI3MiAwLjYyMSAxOC4zNTggLTAuMjgxIDI3LjU3MSBDLTEuNDkzIDM5Ljk5MiAtMi4zODkgNTIuMjIgLTEuODAxIDY0LjcxNiBDLTEuNjE5IDcwLjM3NyAtMi4wOTIgNzMuNTQ3IC02IDc4IEMtMTAuMjg3IDgwLjg1OCAtMTMuOTY2IDgwLjYwOCAtMTkgODAgQy0yMi4xOTEgNzguOTkyIC0yNS4xNTcgNzcuNzc0IC0yOCA3NiBDLTI4LjMzIDc1LjM0IC0yOC42NiA3NC42OCAtMjkgNzQgQy0yOC4zOTQgNzQuMjE3IC0yNy43ODggNzQuNDMzIC0yNy4xNjQgNzQuNjU2IEMtMjEuMjMyIDc2LjYyOCAtMTUuMjY1IDc4LjE3MyAtOSA3NyBDLTYuNTMxIDc1LjA4NSAtNi4wMTMgNzQuMDM5IC01IDcxIEMtNC45NjMgNjkuMDUyIC00Ljk4NyA2Ny4xMDMgLTUuMDQzIDY1LjE1NiBDLTUuMzM4IDUwLjIyNCAtNC44NTIgMzUuNzEyIC0zLjA2MiAyMC44NzUgQy0yLjk3MSAyMC4xMTQgLTIuODggMTkuMzUzIC0yLjc4NSAxOC41NjkgQy0xLjIxOCA1LjcxIC0xLjIxOCA1LjcxIDAgMCBaICIgZmlsbD0iI0FDN0U4MiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTMzLDU2OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzYuODcxIDAuNjE2IDEzLjE0OCAyLjM2IDE5Ljc1IDQuMzEyIEM1Mi4wNiAxMy42MiA4My45ODMgMTYuMDY4IDExNi45NjEgOC40ODggQzExOS44ODQgOC4wMTkgMTIxLjI0NiA4LjE5MyAxMjQgOSBDMTA4LjQzNCAxNS4yMDIgOTIuNDEgMTUuMjkxIDc1Ljg3NSAxNS4zMTIgQzc1LjAzIDE1LjMxNiA3NC4xODUgMTUuMzE5IDczLjMxNCAxNS4zMjMgQzQyLjg4OSAxNS4zOTMgNDIuODg5IDE1LjM5MyAzMS4wNzggMTAuNzg5IEMyOC41MjkgOS44MjEgMjUuOTQ4IDkuMTM1IDIzLjMxMiA4LjQzOCBDMTkuNDg4IDcuNDE2IDE1Ljc1NiA2LjI1MiAxMiA1IEM5LjEwMSA0LjI0OCA2LjIgMy41MDMgMy4yOTMgMi43ODEgQzEgMiAxIDIgMCAwIFogIiBmaWxsPSIjQTI1MzVCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MDksMTE0KSIvPg0KPHBhdGggZD0iTTAgMCBDMi4zMTMgMi4zMTMgMi40OTYgMy40NzkgMy4xMjUgNi42MjUgQzMuMjkzIDcuNDQyIDMuNDYgOC4yNiAzLjYzMyA5LjEwMiBDMy42OTMgOS40MTUgMy42OTMgOS40MTUgNCAxMSBDNCA4LjY5IDQgNi4zOCA0IDQgQzUuMzIgMy4zNCA2LjY0IDIuNjggOCAyIEMxMC4wODQgNy4yNzkgMTAuNTc5IDEyLjM5NSAxMSAxOCBDOS42OCAxOCA4LjM2IDE4IDcgMTggQzYuNjcgMTkuNjUgNi4zNCAyMS4zIDYgMjMgQzQuNjggMjIuNjcgMy4zNiAyMi4zNCAyIDIyIEMyIDIxLjM0IDIgMjAuNjggMiAyMCBDMS4zNCAyMCAwLjY4IDIwIDAgMjAgQy0wLjA4MiAyMS4xMTQgLTAuMTY1IDIyLjIyOCAtMC4yNSAyMy4zNzUgQy0xIDI3IC0xIDI3IC0zLjA2MiAyOC40MzggQy0zLjcwMiAyOC42MjMgLTQuMzQxIDI4LjgwOSAtNSAyOSBDLTUuOTkgMjguMzQgLTYuOTggMjcuNjggLTggMjcgQy04IDI1LjY4IC04IDI0LjM2IC04IDIzIEMtNiAyNCAtNiAyNCAtNSAyNSBDLTUuMDEyIDI0LjQyIC01LjAyMyAyMy44NCAtNS4wMzUgMjMuMjQyIEMtNS4wODggMTguNyAtNC45MTggMTQuNDczIC00IDEwIEMtMy42NyAxMCAtMy4zNCAxMCAtMyAxMCBDLTMgMTQuNjIgLTMgMTkuMjQgLTMgMjQgQy0yLjM0IDI0IC0xLjY4IDI0IC0xIDI0IEMtMS4wMDUgMjMuMzggLTEuMDEgMjIuNzU5IC0xLjAxNiAyMi4xMiBDLTEuMDM3IDE5LjMwOSAtMS4wNSAxNi40OTggLTEuMDYyIDEzLjY4OCBDLTEuMDcxIDEyLjcxMSAtMS4wNzkgMTEuNzM1IC0xLjA4OCAxMC43MjkgQy0xLjA5MSA5Ljc5MSAtMS4wOTQgOC44NTMgLTEuMDk4IDcuODg3IEMtMS4xMDMgNy4wMjMgLTEuMTA4IDYuMTU5IC0xLjExNCA1LjI2OCBDLTEgMyAtMSAzIDAgMCBaICIgZmlsbD0iI0Q5ODY5MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTE0LDI1NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjEyOSAxLjc3IC0wLjEyOSAxLjc3IC0xIDQgQy0zLjU5IDUuODI0IC0zLjU5IDUuODI0IC02LjkzOCA3LjY4OCBDLTEyLjU2NiAxMC45MzQgLTE3LjI1NSAxNC42MTYgLTIxLjk3NyAxOS4xMTcgQy0yNCAyMSAtMjQgMjEgLTI3IDIzIEMtMjcuOTkgMjIuMzQgLTI4Ljk4IDIxLjY4IC0zMCAyMSBDLTI4LjgyNiAxOC4xMTkgLTI3LjY0OSAxNi42NTcgLTI1LjM3NSAxNC40MzggQy0yMyAxMiAtMjMgMTIgLTIzIDkgQy0yMC41NTEgNy4wMjcgLTIwLjU1MSA3LjAyNyAtMTcuMzEyIDQuOTM4IEMtMTYuMjU3IDQuMjQ1IC0xNS4yMDEgMy41NTMgLTE0LjExMyAyLjg0IEMtOC44NzMgLTAuMjU3IC02LjAyNCAtMS40MDEgMCAwIFogIiBmaWxsPSIjRjlDMkMzIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MDEsMTI5KSIvPg0KPHBhdGggZD0iTTAgMCBDMS4yNjQgMy43OTMgMC41MyA0LjQyNyAtMS4xODggNy45MzggQy02LjE4IDE5LjM4MyAtOC4yMDEgMzIuMzY4IC04LjgyNCA0NC43ODUgQy05IDQ3IC05IDQ3IC0xMCA1MCBDLTkuODY4IDUzLjEzIC05LjM0MyA1Ni4yMTYgLTguODc1IDU5LjMxMiBDLTguNzQyIDYwLjIwNSAtOC42MDggNjEuMDk4IC04LjQ3MSA2Mi4wMTggQy03LjM3NyA2OC43ODcgLTUuNjE4IDc0Ljg2NyAtMy4wODYgODEuMjUgQy0yLjE5NSA4My41MDcgLTEuNTEyIDg1LjYzNSAtMSA4OCBDLTEuNjYgODggLTIuMzIgODggLTMgODggQy0xMS40OTMgNjkuMzE0IC0xMy43NjEgNTEuNDE1IC0xMyAzMSBDLTEyLjM0IDMxLjk5IC0xMS42OCAzMi45OCAtMTEgMzQgQy0xMC44NzYgMzIuODg2IC0xMC43NTMgMzEuNzczIC0xMC42MjUgMzAuNjI1IEMtOS4xMzYgMTkuMDgzIC01Ljc3NiAxMC4wNyAwIDAgWiAiIGZpbGw9IiNGMUE2QUUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQwLDEwMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMTc4IC0wLjAyMSAyLjM1NSAtMC4wNDEgMy41NjggLTAuMDYyIEMxMS4xNjggLTAuMDk2IDE3LjczMiAwLjgxNSAyNC45MzggMy4yNSBDMjQuOTM4IDMuNTggMjQuOTM4IDMuOTEgMjQuOTM4IDQuMjUgQzI0LjM2NCA0LjIyIDIzLjc5MSA0LjE4OSAyMy4yIDQuMTU4IEMtMy42MjkgMi43NTkgLTMuNjI5IDIuNzU5IC04LjA2MiAzLjI1IEMtOC43MjIgMy45MSAtOS4zODIgNC41NyAtMTAuMDYyIDUuMjUgQy0xMC4wNjIgNC41OSAtMTAuMDYyIDMuOTMgLTEwLjA2MiAzLjI1IEMtMTAuNzg0IDMuNTU5IC0xMS41MDYgMy44NjkgLTEyLjI1IDQuMTg4IEMtMTYuOTMgNS45NTUgLTIwLjE3MiA2LjUwNyAtMjUuMDYyIDUuMjUgQy0yNS4wNjIgNS45MSAtMjUuMDYyIDYuNTcgLTI1LjA2MiA3LjI1IEMtMjUuNjY4IDcuNDA5IC0yNi4yNzQgNy41NjcgLTI2Ljg5OCA3LjczIEMtMzEuNDUgOC45OTggLTM1LjYyNiAxMC40MjEgLTM5LjgxMiAxMi42MjUgQy00OS42NjcgMTcuNzc5IC01OS44OTUgMjEuNDY5IC03MS4wNjIgMjEuMjUgQy03MS4wNjIgMjAuOTIgLTcxLjA2MiAyMC41OSAtNzEuMDYyIDIwLjI1IEMtNzAuNTg4IDIwLjEyOCAtNzAuNTg4IDIwLjEyOCAtNjguMTg4IDE5LjUwOCBDLTU3Ljk4MyAxNi43NDcgLTQ4LjQwOSAxMy4wMDggLTM4LjY5NCA4Ljg1NCBDLTMxLjU4MSA1LjgzIC0yNC41NTUgMy4xOTYgLTE3LjA2MiAxLjI1IEMtMTYuNDc1IDEuMDc2IC0xNS44ODggMC45MDMgLTE1LjI4MiAwLjcyNCBDLTEwLjMwMiAtMC4zMzkgLTUuMDcxIDAuMDIyIDAgMCBaICIgZmlsbD0iI0FCNUE2NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzgzLjA2MjUsMTA5Ljc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zOTcgMC4wMDIgMC4zOTcgMC4wMDIgMi40MDYgMC4wMTMgQzI1LjQxNSAwLjQ0MyA0NS42MTUgOC45NjQgNjEuNzUgMjUuMzEyIEM2Mi40NDEgMjYuMDA1IDYzLjEzMiAyNi42OTcgNjMuODQ0IDI3LjQxIEM2OC40NTQgMzIuMzM0IDcyLjIzNSAzOC4wMzYgNzQuNzUgNDQuMzEyIEM3NC40MiA0NS4zMDMgNzQuMDkgNDYuMjkyIDczLjc1IDQ3LjMxMiBDNzMuMTkzIDQ2LjMzNCA3Mi42MzYgNDUuMzU2IDcyLjA2MiA0NC4zNDggQzYwLjk1OSAyNS4xMjggNDYuOTc5IDEyLjkxMSAyNS41MiA2LjMyIEMxNi4xNjQgMy44MyA2LjgyNiAzLjE4MSAtMi44MTIgMi43NSBDLTMuMjY5IDIuNzI4IC0zLjI2OSAyLjcyOCAtNS41OCAyLjYxOSBDLTcuODAzIDIuNTE0IC0xMC4wMjcgMi40MTIgLTEyLjI1IDIuMzEyIEMtOC4xOTIgMC4wNTYgLTQuNTYxIC0wLjAzMyAwIDAgWiAiIGZpbGw9IiNBRjdCODEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg0MC4yNSw2NS42ODc1KSIvPg0KPHBhdGggZD0iTTAgMCBDLTMuMTk3IDIuODY2IC02LjUzOSA0Ljg4MyAtMTAuMzEyIDYuODc1IEMtMjEuMjQyIDEyLjc1NSAtMjkuMiAyMC45MTYgLTM3LjcwNyAyOS44NCBDLTQwIDMyIC00MCAzMiAtNDIgMzIgQy00MC44MDMgMjYuMzg0IC0zOC44OSAyMy4xMDQgLTM0LjY4OCAxOS4xMjUgQy0zNC4xNTkgMTguNjEzIC0zMy42MzEgMTguMSAtMzMuMDg2IDE3LjU3MiBDLTExLjE4MyAtMy4xMTEgLTExLjE4MyAtMy4xMTEgMCAwIFogIiBmaWxsPSIjQzI2OTc1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5Miw2MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzkuMDIyIDYuMDE1IDEzLjkyNiAyNC44MzkgMTYuMzc1IDM1LjE4OCBDMTYuODc0IDM4LjIzMiAxNy4xOTggNDAuOTMxIDE3IDQ0IEMxNy40OTUgNDMuODM1IDE3LjQ5NSA0My44MzUgMjAgNDMgQzE5LjkwNyA0OC45NDUgMTkuODAxIDU0Ljg5IDE5LjY4MyA2MC44MzQgQzE5LjY0NCA2Mi44NTggMTkuNjA5IDY0Ljg4MSAxOS41NzggNjYuOTA1IEMxOS41MzMgNjkuODA5IDE5LjQ3NSA3Mi43MTMgMTkuNDE0IDc1LjYxNyBDMTkuNDA4IDc2LjA3MSAxOS40MDggNzYuMDcxIDE5LjM3OSA3OC4zNyBDMTkuMzU5IDc5LjIxMSAxOS4zMzkgODAuMDUxIDE5LjMxOSA4MC45MTcgQzE5LjMwNiA4MS42NTkgMTkuMjkyIDgyLjQwMSAxOS4yNzggODMuMTY1IEMxOSA4NSAxOSA4NSAxNyA4NyBDMTYuOTg1IDg2LjEzIDE2Ljk3MSA4NS4yNiAxNi45NTYgODQuMzY0IEMxNi40MzUgNTYuNDc3IDE0LjYwNSAzMC43NTMgMS42ODggNS4zNzUgQzAgMiAwIDIgMCAwIFogIiBmaWxsPSIjRjdDMEMwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NjAsMjczKSIvPg0KPHBhdGggZD0iTTAgMCBDOS4xNzYgMi43MiA5LjE3NiAyLjcyIDEzLjMxMiA0LjEyNSBDMTUuODY1IDQuOTU2IDE4LjM1OSA1LjUzNCAyMSA2IEMyMC4zNjEgNi4yODkgMTkuNzIxIDYuNTc3IDE5LjA2MiA2Ljg3NSBDMTcgOCAxNyA4IDE2IDEwIEMzMy44NTIgMTIuMDc4IDU1LjQ0IDEzLjI4IDcyIDUgQzcyLjk5IDUuNjYgNzMuOTggNi4zMiA3NSA3IEM1Mi4wODQgMTcuMjUyIDIyLjI1MyAxNS43MiAtMSA3IEMtMSA0LjM3OSAtMC42ODcgMi40OTEgMCAwIFogIiBmaWxsPSIjQzE2ODczIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NTIsNDM5KSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjY2IDAgMS4zMiAwIDIgQy0wLjY2IDIgLTEuMzIgMiAtMiAyIEMtMiAyLjY2IC0yIDMuMzIgLTIgNCBDLTEuMDEgNC4zMyAtMC4wMiA0LjY2IDEgNSBDMSA1LjY2IDEgNi4zMiAxIDcgQzUuMzc2IDcuNTkzIDkuNTc1IDguMTM4IDE0IDggQzE0IDcuMzQgMTQgNi42OCAxNCA2IEMxMy41MTUgNS44NTYgMTMuNTE1IDUuODU2IDExLjA2MiA1LjEyNSBDOCA0IDggNCA3IDIgQzkuOTcgMi42NiAxMi45NCAzLjMyIDE2IDQgQzE2IDQuNjYgMTYgNS4zMiAxNiA2IEMxNi42OTkgNS41NTUgMTcuMzk3IDUuMTExIDE4LjExNyA0LjY1MiBDMTguNTcyIDQuMzY5IDE4LjU3MiA0LjM2OSAyMC44NzUgMi45MzggQzIxLjMyNyAyLjY1MyAyMS4zMjcgMi42NTMgMjMuNjE3IDEuMjE1IEMyNC40MDQgMC44MTQgMjUuMTkgMC40MTMgMjYgMCBDMjYuNjYgMC4zMyAyNy4zMiAwLjY2IDI4IDEgQzI1LjM2IDIuOTggMjIuNzIgNC45NiAyMCA3IEMyMC42NiA4LjMyIDIxLjMyIDkuNjQgMjIgMTEgQzE4Ljk1NiAxMC45NCAxNS45MTcgMTAuODUzIDEyLjg3NSAxMC43NSBDMTIuNDQ3IDEwLjc0MyAxMi40NDcgMTAuNzQzIDEwLjI4MSAxMC43MDcgQzQuNjQ1IDEwLjQ5IDEuMjk5IDkuNzUgLTMgNiBDLTMgNS4zNCAtMyA0LjY4IC0zIDQgQy01LjAyIDQuNjAyIC03LjAyMSA1LjI3MyAtOSA2IEMtOS4zMyA2LjY2IC05LjY2IDcuMzIgLTEwIDggQy05LjQxOSA4LjI4NyAtOC44MzcgOC41NzUgLTguMjM4IDguODcxIEMtNi44NjYgOS41NjMgLTUuNTA2IDEwLjI3OSAtNC4xNjggMTEuMDM1IEMyLjA0NyAxNC4yNTkgNy45NzEgMTQuNTQ4IDE0Ljg0IDE0LjcyNyBDMTggMTUgMTggMTUgMjAgMTcgQzcuNDM4IDE3Ljk1OCAtMC4xMTcgMTYuMzYzIC0xMSAxMCBDLTEyLjY1MiA5LjI5OSAtMTQuMzE1IDguNjE4IC0xNiA4IEMtMTYgNy4zNCAtMTYgNi42OCAtMTYgNiBDLTE0LjM1IDYgLTEyLjcgNiAtMTEgNiBDLTExIDUuMzQgLTExIDQuNjggLTExIDQgQy05LjU0NCAzLjMyOSAtOC4wODUgMi42NjMgLTYuNjI1IDIgQy01LjgxMyAxLjYyOSAtNS4wMDEgMS4yNTcgLTQuMTY0IDAuODc1IEMtMiAwIC0yIDAgMCAwIFogIiBmaWxsPSIjRDU5RUExIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3ODgsMjkxKSIvPg0KPHBhdGggZD0iTTAgMCBDOC4wODggNi4yMjEgMTEuNjY5IDEyLjg2NSAxMyAyMyBDMTMuMTM4IDI2LjAyNCAxMy4wOTYgMjguOTcgMTMgMzIgQzEyLjY3IDMyIDEyLjM0IDMyIDEyIDMyIEMxMS44NTYgMzEuMDUxIDExLjcxMSAzMC4xMDIgMTEuNTYyIDI5LjEyNSBDMTEgMjYgMTEgMjYgMTAgMjQgQzcuNDM4IDIzLjM3NSA3LjQzOCAyMy4zNzUgNSAyMyBDNSAyMS42OCA1IDIwLjM2IDUgMTkgQzQuMDEgMTkuOTkgMy4wMiAyMC45OCAyIDIyIEMyIDIxLjAxIDIgMjAuMDIgMiAxOSBDMS4zNCAxOS4zMyAwLjY4IDE5LjY2IDAgMjAgQzAgMTguMDIgMCAxNi4wNCAwIDE0IEMtMC4zMyAxNCAtMC42NiAxNCAtMSAxNCBDLTAuNjcgOS4zOCAtMC4zNCA0Ljc2IDAgMCBaICIgZmlsbD0iI0Q1QURBRSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzM1LDE0OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNTc4IDAuMTU1IDAuNTc4IDAuMTU1IDMuNSAwLjkzOCBDNy42NTQgMS45ODMgMTEuNzQzIDIuNTQ0IDE2IDMgQzE2LjMzIDQuMzIgMTYuNjYgNS42NCAxNyA3IEMxNS4zNSA3IDEzLjcgNyAxMiA3IEMxMiA3LjY2IDEyIDguMzIgMTIgOSBDMTIuNjYgOSAxMy4zMiA5IDE0IDkgQzE0IDkuNjYgMTQgMTAuMzIgMTQgMTEgQzExLjU4MyAxMS4wNTQgOS4xNjcgMTEuMDk0IDYuNzUgMTEuMTI1IEM2LjA2OCAxMS4xNDIgNS4zODYgMTEuMTU5IDQuNjg0IDExLjE3NiBDMC44ODYgMTEuMjEzIC0xLjc1MyAxMC45OTYgLTUgOSBDLTUuOTkgOC43MTEgLTYuOTggOC40MjMgLTggOC4xMjUgQy0xMS4yMjQgNi45MTYgLTEyLjc2OCA1LjU3NSAtMTUgMyBDLTkuMDg3IDIuNzQzIC0zLjc2MSAzLjcwMiAyIDUgQzEuMzQgMy4zNSAwLjY4IDEuNyAwIDAgWiAiIGZpbGw9IiNBMzRGNUIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExNiwxOTgpIi8+DQo8cGF0aCBkPSJNMCAwIEM1LjMzNiAwLjc2MiA5LjAzOCAxLjg1MiAxMy41IDQuODc1IEMxOC4wNTMgNy44MiAyMi4yNjggOC45MzIgMjcuNSAxMCBDMzcuOTIzIDEyLjE4MyA0NC40NjcgMTYuMjExIDUxLjczIDIzLjk5MiBDNTQuNDg2IDI2LjQzIDU3LjM0NSAyNy45MDYgNjAuNjI1IDI5LjU2MiBDNjkuMTAxIDMzLjkxMyA3My4wMTggMzguNTc4IDc2LjMyIDQ3LjQ4OCBDNzcuMzA4IDUxLjEzNyA3Ny4yNzggNTQuMjQyIDc3IDU4IEM3Ni42NyA1OCA3Ni4zNCA1OCA3NiA1OCBDNzUuODE4IDU3LjIwMyA3NS42MzYgNTYuNDA3IDc1LjQ0OSA1NS41ODYgQzczLjQzMyA0Ny4wODYgNzEuNjAyIDQxLjAxMSA2NSAzNSBDNjIuOTE0IDMzLjgyNSA2MC43ODUgMzIuNzIxIDU4LjYyNSAzMS42ODggQzU0LjQgMjkuNTExIDUxLjM0OSAyNy43MDQgNDguNDM4IDIzLjkzOCBDNDIuMjc0IDE2LjExOSAzMy4zNTMgMTMuODIgMjMuODgzIDEyLjYyMSBDMTkuNzc5IDExLjczNyAxNi43OSA5Ljc1IDEzLjMyIDcuNDU3IEMxMC4wMjQgNS4zODcgNi42NzMgNC4yNjcgMyAzIEMxLjY1MyAyLjM2IDAuMzExIDEuNzEgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0FDN0I3QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTU0LDIwMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuNiAxLjcxMiA2Ljk1NiAzLjc2NyAxMC4zNzUgNS44MTIgQzE3LjMwNCA5Ljg3NiAyNC4zNDggMTIuNTgxIDMyIDE1IEMzMS42NyAxNi4zMiAzMS4zNCAxNy42NCAzMSAxOSBDMTguOTA1IDE2LjkyNSA4LjIyNyAxNC40ODggLTEgNiBDLTAuNjcgNC42OCAtMC4zNCAzLjM2IDAgMiBDMCAyLjY2IDAgMy4zMiAwIDQgQzAuNjYgNCAxLjMyIDQgMiA0IEMxLjM0IDIuNjggMC42OCAxLjM2IDAgMCBaICIgZmlsbD0iI0YzQTZCMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzMsMTc0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjY2IDAuNjYgMS4zMiAxIDIgQy0wLjI2OSA0LjE1OSAtMS41ODMgNi4xOTEgLTMgOC4yNSBDLTcuMDI0IDE0LjI3NyAtMTAuMzY2IDIwLjQwOSAtMTMuNDkyIDI2Ljk0MSBDLTE3LjIwMyAzNC40NjkgLTE3LjIwMyAzNC40NjkgLTIxIDM3IEMtMjEuNjYgMzcuOTkgLTIyLjMyIDM4Ljk4IC0yMyA0MCBDLTIyLjUyMiAzNC4wMiAtMjEuMjc2IDI5LjYwNiAtMTguNSAyNC4zMTIgQy0xOC4xNDggMjMuNjI4IC0xNy43OTcgMjIuOTQ0IC0xNy40MzQgMjIuMjQgQy03LjgzMyA0LjAyIC03LjgzMyA0LjAyIDAgMCBaICIgZmlsbD0iI0Y1QjJCNiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDgsNzgpIi8+DQo8cGF0aCBkPSJNMCAwIEM3LjIzMiAwLjM3NyAxMy4zNDcgMS44MyAyMC4wNjIgNC41IEMyMC45NyA0Ljg1NSAyMS44NzggNS4yMTEgMjIuODEzIDUuNTc3IEM0Mi43NDkgMTMuNTc0IDY1LjQ3NiAyNS44MzggNzggNDQgQzc1IDQ0IDc1IDQ0IDcyLjYwOSA0MS43NjIgQzcxLjY1MyA0MC43NCA3MC43IDM5LjcxNSA2OS43NSAzOC42ODggQzU0LjAyNyAyMi40MjMgMjguMTkyIDUuNDcyIDUuMTI1IDMuMzc1IEM0LjM0NCAzLjMgMy41NjMgMy4yMjUgMi43NTggMy4xNDggQzIuMTc4IDMuMDk5IDEuNTk4IDMuMDUgMSAzIEMwLjY3IDIuMDEgMC4zNCAxLjAyIDAgMCBaICIgZmlsbD0iI0IxN0Y4MyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTI0LDIzKSIvPg0KPHBhdGggZD0iTTAgMCBDMjQuMDQ3IDUuNDMyIDQ0LjU1MiAyMy45NTkgNjIuMDk0IDQwLjM0NCBDNjYuOTEgNDQuNzQ2IDcxLjk0OSA0OC44NzEgNzcgNTMgQzc2LjUwNSA1My4xNjUgNzYuNTA1IDUzLjE2NSA3NCA1NCBDNzMuMjk5IDUzLjM1OSA3Mi41OTcgNTIuNzE5IDcxLjg3NSA1Mi4wNTkgQzY2LjMwMiA0Ni45NzggNjAuNzEgNDEuOTI3IDU1IDM3IEM1NC4wODEgMzYuMTkgNTMuMTYyIDM1LjM4MSA1Mi4yMTUgMzQuNTQ3IEMzNy43NjEgMjEuOTM3IDIyLjI3NSAxMS4yNTMgNC42MjUgMy42MjUgQzEgMiAxIDIgMCAwIFogIiBmaWxsPSIjQjQ4ODhEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNzEsNjkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuMzMgMCAwLjY2IDAgMSBDLTAuNTM5IDEuMDY4IC0wLjUzOSAxLjA2OCAtMy4yNyAxLjQxIEMtMTQuNDk4IDIuOTcgLTI0LjUwNCA2LjAyOCAtMzUuMDE0IDEwLjIyNyBDLTM3LjY0NCAxMS4yNTEgLTQwLjMxMiAxMi4xNCAtNDMgMTMgQy00My4zMyAxMS42OCAtNDMuNjYgMTAuMzYgLTQ0IDkgQy0zMC45MDYgLTAuNjQ0IC0xNS42NTMgLTMuNTkgMCAwIFogIiBmaWxsPSIjREU4Qjk0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MzYsNjgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjQwMiAwLjAxIDAuNDAyIDAuMDEgMi40MzggMC4wNjIgQzIuNDM4IDAuNzIyIDIuNDM4IDEuMzgyIDIuNDM4IDIuMDYyIEMxLjU4IDIuMzg2IDAuNzIzIDIuNzEgLTAuMTYgMy4wNDMgQy0xMC4xNzQgNi45MjUgLTE5Ljc3NiAxMS40NCAtMjkuMzk0IDE2LjIwOSBDLTMzLjg2OSAxOC40MjYgLTM4LjM1MiAyMC42MjUgLTQyLjgzNiAyMi44MjQgQy00My43MzUgMjMuMjY1IC00NC42MzQgMjMuNzA3IC00NS41NiAyNC4xNjEgQy01NC4zNyAyOC40NzYgLTYzLjIzNSAzMi42NjYgLTcyLjEyNSAzNi44MTIgQy03Mi44MTkgMzcuMTM2IC03My41MTMgMzcuNDYgLTc0LjIyOCAzNy43OTQgQy03OC4wMDQgMzkuNTU1IC04MS43ODIgNDEuMzExIC04NS41NjIgNDMuMDYyIEMtODUuNzI3IDQyLjU2NyAtODUuNzI3IDQyLjU2NyAtODYuNTYyIDQwLjA2MiBDLTg1Ljg3IDM5Ljc4MyAtODUuMTc4IDM5LjUwMyAtODQuNDY1IDM5LjIxNSBDLTcwLjgzOCAzMy42MzEgLTU3LjcyOCAyNy4xNjMgLTQ0LjU4NyAyMC41MzYgQy0zMy44OSAxNS4xNDcgLTIzLjA3NyAxMC4wNDEgLTEyLjE4NSA1LjA2MiBDLTExLjYyNiA0LjgwNiAtMTEuNjI2IDQuODA2IC04LjgwMSAzLjUxMiBDLTguMzA2IDMuMjg3IC04LjMwNiAzLjI4NyAtNS44MDIgMi4xNDcgQy0xLjQ0MSAwLjAzNSAtMS40NDEgMC4wMzUgMCAwIFogIiBmaWxsPSIjRDVCMUI0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMTcuNTYyNSwyMTcuOTM3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMzIDEuOTggMyAzLjk2IDMgNiBDNS45NyA2IDguOTQgNiAxMiA2IEMxMS4zNCA2LjY2IDEwLjY4IDcuMzIgMTAgOCBDOS4zNzUgMTAuMTI1IDkuMzc1IDEwLjEyNSA5IDEyIEM5LjgzNCAxMS45ODggMTAuNjY4IDExLjk3NyAxMS41MjcgMTEuOTY1IEMxOC4xMTcgMTEuOTEyIDI0LjQ2OSAxMi4xMTQgMzEgMTMgQzMxIDEzLjMzIDMxIDEzLjY2IDMxIDE0IEMzMC4zNDkgMTQuMDI1IDI5LjY5OSAxNC4wNSAyOS4wMjggMTQuMDc2IEMyNi4wODEgMTQuMTkyIDIzLjEzNCAxNC4zMTUgMjAuMTg4IDE0LjQzOCBDMTkuNjc1IDE0LjQ1NyAxOS42NzUgMTQuNDU3IDE3LjA4NCAxNC41NTcgQzE2LjEwMSAxNC41OTkgMTUuMTE4IDE0LjY0IDE0LjEwNSAxNC42ODQgQzEzLjE5OSAxNC43MiAxMi4yOTQgMTQuNzU3IDExLjM2IDE0Ljc5NSBDOSAxNSA5IDE1IDYgMTYgQzUuNjcgMTYuNjYgNS4zNCAxNy4zMiA1IDE4IEM1Ljk5IDE4LjY2IDYuOTggMTkuMzIgOCAyMCBDNC4zNyAyMC4zMyAwLjc0IDIwLjY2IC0zIDIxIEMtMiAxNiAtMiAxNiAtMC45NDUgMTMuNTUxIEMwLjE0OCAxMC42IDAuMjAxIDguMzIyIDAuMTI1IDUuMTg4IEMwLjEwNyA0LjIxMiAwLjA4OSAzLjIzNiAwLjA3IDIuMjMgQzAuMDQ3IDEuNDk0IDAuMDI0IDAuNzU4IDAgMCBaICIgZmlsbD0iI0NDNzM3QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDY2LDYxNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMzLjEyNSA1LjYyNSAzLjEyNSA1LjYyNSAyIDkgQzEuNjgyIDE1LjQwMiAxLjg1MyAyMS42OTIgMyAyOCBDLTMuNDI2IDI2LjY2NiAtMy40MjYgMjYuNjY2IC01LjkzOCAyMy43NSBDLTcuOTQ2IDE4LjU1MSAtNy4xMjQgMTQuNTg3IC00LjkxNiA5LjU0NSBDLTQuNjM0IDguOTMyIC00LjM1MyA4LjMxOSAtNC4wNjIgNy42ODggQy0zLjc4NSA3LjA1NSAtMy41MDcgNi40MjMgLTMuMjIxIDUuNzcxIEMtMS4xNzcgMS4xNzcgLTEuMTc3IDEuMTc3IDAgMCBaICIgZmlsbD0iI0Y1QkZCRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDMyLDM2MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjAwNCAwLjU4OCAxLjAwOCAxLjE3NiAxLjAxMiAxLjc4MSBDMS4yNDIgMjAuNjAyIDMuMzU3IDM2Ljc5MyAxNy40MzggNTAuNjI1IEMyNi4wNTEgNTcuNjgzIDM2Ljk3OSA2Mi4zNTQgNDcuODQgNjQuNDMgQzQ4LjE5NiA2NC41MjQgNDguMTk2IDY0LjUyNCA1MCA2NSBDNTAuMzMgNjUuNjYgNTAuNjYgNjYuMzIgNTEgNjcgQzM1LjE0MSA2Ni42MTQgMjAuOTc4IDU3Ljk5OCAxMC4yMjcgNDYuNzM0IEM2LjUzOSA0Mi4yMDYgNC4xNDcgMzcuNDA2IDIgMzIgQzEuNjYxIDMxLjE1MSAxLjMyMiAzMC4zMDEgMC45NzMgMjkuNDI2IEMtMS44NTcgMjAuOTExIC0yLjg2MyA4LjU5IDAgMCBaICIgZmlsbD0iI0FFN0I4MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTgsMTIyKSIvPg0KPHBhdGggZD0iTTAgMCBDMy44NTggNy40MDkgNy45ODkgMTUuNDk0IDcgMjQgQzUuMTI1IDI0LjYyNSA1LjEyNSAyNC42MjUgMyAyNSBDMi4zNCAyNC4zNCAxLjY4IDIzLjY4IDEgMjMgQzAuNjcgMjQuNjUgMC4zNCAyNi4zIDAgMjggQy0xLjY1IDI4LjMzIC0zLjMgMjguNjYgLTUgMjkgQy01LjMzIDI3LjY4IC01LjY2IDI2LjM2IC02IDI1IEMtNi42NiAyNSAtNy4zMiAyNSAtOCAyNSBDLTguMzMgMjUuNjYgLTguNjYgMjYuMzIgLTkgMjcgQy05LjMzIDI1LjM1IC05LjY2IDIzLjcgLTEwIDIyIEMtOS4zNCAyMiAtOC42OCAyMiAtOCAyMiBDLTggMjIuNjYgLTggMjMuMzIgLTggMjQgQy03LjAxIDI0IC02LjAyIDI0IC01IDI0IEMtNC42NyAyMS42OSAtNC4zNCAxOS4zOCAtNCAxNyBDLTMuMDEgMTcgLTIuMDIgMTcgLTEgMTcgQy0xIDE3Ljk5IC0xIDE4Ljk4IC0xIDIwIEMtMC4zNCAyMCAwLjMyIDIwIDEgMjAgQzAuNjkyIDE4LjM1MyAwLjM3OSAxNi43MDggMC4wNjIgMTUuMDYyIEMtMC4xMTIgMTQuMTQ2IC0wLjI4NiAxMy4yMjkgLTAuNDY1IDEyLjI4NSBDLTEgMTAgLTEgMTAgLTIgOSBDLTIuMjk0IDUuMzc5IC0xLjg1MSAzLjEyMyAwIDAgWiAiIGZpbGw9IiNERTkyOUQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkyNCwyNTUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjQ4OCAwLjAwOSAwLjQ4OCAwLjAwOSAyLjk1NyAwLjA1NSBDMy42OTMgMC4wNzggNC40MjkgMC4xMDEgNS4xODggMC4xMjUgQzUuNTE4IDEuNDQ1IDUuODQ3IDIuNzY1IDYuMTg4IDQuMTI1IEMtMC4xNzcgOS43NDkgLTQuMjkzIDExLjQxNCAtMTIuODEyIDExLjEyNSBDLTEzLjQ3MiA5LjgwNSAtMTQuMTMzIDguNDg1IC0xNC44MTIgNy4xMjUgQy0xMC42NTUgMS4yNzMgLTcuMTA0IC0wLjE3MSAwIDAgWiAiIGZpbGw9IiNGN0Q2RDIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgwMS44MTI1LDIzMS44NzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjUgMS4xMjUgMi41IDEuMTI1IDQgMyBDNC4yNSA2LjE4OCA0LjI1IDYuMTg4IDQgOSBDLTEuMjM3IDEwLjc0NiAtNS40NyAxMS4zNjkgLTExIDExIEMtMTEuOTkgMTAuMzQgLTEyLjk4IDkuNjggLTE0IDkgQy0xMy42MzkgMy41ODEgLTEzLjYzOSAzLjU4MSAtMTAuOTM4IDEuMTI1IEMtNi45MjIgLTAuNDEzIC00LjMwNSAtMC40MSAwIDAgWiAiIGZpbGw9IiNGNENGQ0IiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE1OCwyMTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMyIDIgMiAyIDIuMTg4IDQuMzM2IEMxLjMzMyAxOC4xODEgLTMuMTM1IDMxLjUgLTkgNDQgQy05Ljk5IDQzLjY3IC0xMC45OCA0My4zNCAtMTIgNDMgQy0xMS44NDEgNDIuNDg3IC0xMS42ODMgNDEuOTc0IC0xMS41MiA0MS40NDUgQy0zLjg3NCAxNi4zNTMgLTMuODc0IDE2LjM1MyAtMi40NTcgNS4yODUgQy0yIDMgLTIgMyAwIDAgWiAiIGZpbGw9IiNFREFGQUYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYyMSwyMDgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuMzMgMCAwLjY2IDAgMSBDLTAuMzM5IDEuMDA3IC0wLjMzOSAxLjAwNyAtMi4wNTcgMS4wNDQgQy0yNS44MSAxLjYxMyAtNDYuOTMxIDQuMDQxIC02Ni41ODIgMTguMzk4IEMtNjguODE4IDE5Ljg4IC03MC4zODEgMjAuNTczIC03MyAyMSBDLTY1LjYyNCAxMy4xNTkgLTU2LjM2IDcuODEgLTQ2IDUgQy00NiA0LjAxIC00NiAzLjAyIC00NiAyIEMtMzEuMDk4IC0xLjA5MSAtMTUuMDggLTMuMDk2IDAgMCBaICIgZmlsbD0iI0FFNzc3QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTU0LDY0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC45OSAwLjMzIDEuOTggMC42NiAzIDEgQzIuNjI1IDEuNTIyIDIuMjUgMi4wNDQgMS44NjMgMi41ODIgQy0xLjczMSA3Ljc1MiAtNC40MDQgMTIuODYgLTYuNzI3IDE4LjcxNSBDLTguMjAyIDIxLjM2MyAtOS4yNTUgMjEuODc1IC0xMiAyMyBDLTE0LjE1MyAyNS40ODQgLTE1LjU2MiAyOC4wNjMgLTE3IDMxIEMtMTcuMDU0IDI4LjU4MyAtMTcuMDk0IDI2LjE2NyAtMTcuMTI1IDIzLjc1IEMtMTcuMTQyIDIzLjA2OCAtMTcuMTU5IDIyLjM4NiAtMTcuMTc2IDIxLjY4NCBDLTE3LjIxMiAxNy45MzkgLTE3LjA3OSAxNS4xNzYgLTE1IDEyIEMtMTQuMzQgMTIuNjYgLTEzLjY4IDEzLjMyIC0xMyAxNCBDLTEyLjM0IDE0IC0xMS42OCAxNCAtMTEgMTQgQy05LjY2OCAxMi40NjEgLTkuNjY4IDEyLjQ2MSAtOC4xODggMTAuMzc1IEMtNS41ODggNi43ODUgLTIuODcgMy4zNzcgMCAwIFogIiBmaWxsPSIjRTg5MjlFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MTYsMjE2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjY2IDAuNjYgMS4zMiAxIDIgQzAuMzYxIDIuODA0IC0wLjI3OSAzLjYwOSAtMC45MzggNC40MzggQy0zLjI1MiA3Ljg0OSAtMy41NDQgMTAuODk0IC0zLjcyNyAxNC45NDkgQy00IDE3IC00IDE3IC02IDIwIEMtNi4zNzkgMjIuNDEgLTYuMzc5IDIyLjQxIC02LjU2MiAyNS4wNjIgQy02LjkwNCAyOS44MDggLTYuOTA0IDI5LjgwOCAtOCAzMiBDLTguNjYgMzIgLTkuMzIgMzIgLTEwIDMyIEMtMTAuMjY2IDMzLjE5MiAtMTAuNTMxIDM0LjM4NSAtMTAuODA1IDM1LjYxMyBDLTExLjE2MSAzNy4xOCAtMTEuNTE4IDM4Ljc0NiAtMTEuODc1IDQwLjMxMiBDLTEyLjA0OSA0MS4wOTggLTEyLjIyMyA0MS44ODQgLTEyLjQwMiA0Mi42OTMgQy0xMi41NzYgNDMuNDUxIC0xMi43NSA0NC4yMDggLTEyLjkzIDQ0Ljk4OCBDLTEzLjA4NyA0NS42ODUgLTEzLjI0NCA0Ni4zODEgLTEzLjQwNiA0Ny4wOTkgQy0xNCA0OSAtMTQgNDkgLTE2IDUyIEMtMTYuMzkgNTMuOTkgLTE2LjczMiA1NS45OSAtMTcgNTggQy0xNy4zMyA1OCAtMTcuNjYgNTggLTE4IDU4IEMtMTguOTQyIDQ2LjIwNSAtMTYuNDk1IDM4Ljc0MyAtMTAgMjkgQy05Ljg1MiAyNi44NTggLTkuNzc5IDI0LjcxIC05Ljc1IDIyLjU2MiBDLTkuMjc1IDE0LjA3NiAtNi40OTggNS44MTcgMCAwIFogIiBmaWxsPSIjRjZCRUJEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1NDcsNDU1KSIvPg0KPHBhdGggZD0iTTAgMCBDMy45ODkgMS42OTcgNy4xMTIgNC40MTIgMTAuNDM4IDcuMTI1IEMyNi40NTkgMTkuODY3IDQxLjc2NiAyNi42NjYgNjIuMzc1IDI3LjU2MiBDNjIuODM4IDI3LjU4NCA2Mi44MzggMjcuNTg0IDY1LjE4NCAyNy42OTMgQzY3LjQ1NiAyNy43OTkgNjkuNzI4IDI3LjkwMSA3MiAyOCBDNjcuOTMxIDMwLjcxMyA2NC43ODEgMzAuMzQ0IDYwIDMwLjMxMiBDNTkuMTQxIDMwLjMwOCA1OC4yODIgMzAuMzAzIDU3LjM5NiAzMC4yOTggQzUwLjg1NCAzMC4xNzcgNDUuMTQgMjkuMzUgMzkgMjcgQzM4LjA0MSAyNi42NiAzNy4wODIgMjYuMzE5IDM2LjA5NCAyNS45NjkgQzIzLjQwMSAyMS4xMjcgNy43MzkgMTEuNjA4IDAgMCBaICIgZmlsbD0iI0I1N0Y4NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjM5LDkxKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjY2IDAgMS4zMiAwIDIgQy0wLjkwOCAyLjU3NyAtMS44MTUgMy4xNTUgLTIuNzUgMy43NSBDLTguNzM5IDcuODk2IC0xMC4yOTcgMTIuMzg2IC0xMS41ODkgMTkuMjMgQy0xMi4yNTQgMjMuNzEgLTEyLjM0MiAyOC4xNjYgLTEyLjQzOCAzMi42ODggQy0xMy4wMjMgNTAuMTUgLTE1LjE5MiA2Ny4xODUgLTIwIDg0IEMtMjEuMTA5IDgyLjQ5MiAtMjEuMTA5IDgyLjQ5MiAtMjIgODAgQy0yMS41NDEgNzcuMjc1IC0yMC45ODYgNzQuNzczIC0yMC4yNSA3Mi4xMjUgQy0xNi41MzkgNTguNDMyIC0xNS41OCA0NC42MDkgLTE0Ljk3MSAzMC41MDYgQy0xNC4xMzkgMTEuODA3IC0xNC4xMzkgMTEuODA3IC04IDUuMTI1IEMtNy41MDUgNC41NzEgLTcuMDEgNC4wMTYgLTYuNSAzLjQ0NSBDLTQuNDY1IDEuNDg1IC0yLjkxNyAwIDAgMCBaICIgZmlsbD0iI0E1Njk2RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjQxLDE1MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEyLjM5MyAxLjYyMSAyNC44MDUgMTUuNzg3IDMyLjE4OCAyNS4xMjUgQzQwLjM0NiAzNS44NDggNTAuMjI4IDUyLjE4NSA0OSA2NiBDNDcuMjggNjIuODk4IDQ2LjE5NiA1OS42NzggNDUuMDk4IDU2LjMxNSBDNDAuNzAzIDQzLjAwNSAzNC4zOTMgMzEuNTI2IDI1IDIxIEMyNC42MzcgMjAuNTkgMjQuNjM3IDIwLjU5IDIyLjgwMSAxOC41MTYgQzE2Ljg0MSAxMi4xNzEgMTAuMjM0IDcuNTYxIDIuOTMgMi45MzQgQzEuOTYzIDIuMjk2IDAuOTk2IDEuNjU3IDAgMSBDMCAwLjY3IDAgMC4zNCAwIDAgWiAiIGZpbGw9IiNBOTdBN0YiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwNSw1OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMxLjgyMyAzLjUzMiAxLjA0NCAzLjg2MyAtMi4wNjIgNS42ODggQy0yLjc5NiA2LjEyNCAtMy41MjkgNi41NjEgLTQuMjg1IDcuMDEyIEMtNC44NTEgNy4zMzggLTUuNDE3IDcuNjY0IC02IDggQzAuMzQ5IDQuMTgzIDUuNTE5IDEuMjgyIDEzIDEgQzEzIDEuNjYgMTMgMi4zMiAxMyAzIEMxMi40MTcgMy4xNDcgMTEuODM1IDMuMjk0IDExLjIzNCAzLjQ0NSBDNi4xMzcgNC44NCAxLjcxMiA2LjU5NyAtMi45MzggOS4xMjUgQy0xMi4xMTUgMTMuODQ5IC0yMC4xODMgMTMuNTc3IC0zMCAxMSBDLTMwIDEwLjM0IC0zMCA5LjY4IC0zMCA5IEMtMjYuNyA5IC0yMy40IDkgLTIwIDkgQy0yMS4zMiA4LjM0IC0yMi42NCA3LjY4IC0yNCA3IEMtMjEuNDM5IDUuNzIgLTE5Ljc5IDYuMDM5IC0xNi45MzggNi4xODggQy0xMS4yMDEgNi4yNTUgLTYuOTAyIDQuOTUyIC0yIDIgQy0xLjM0IDEuMzQgLTAuNjggMC42OCAwIDAgWiAiIGZpbGw9IiNDOTlBOUMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgzOSwyOTkpIi8+DQo8cGF0aCBkPSJNMCAwIEM4Ljg3MyA0LjgxNyAxMi41NDggMTEuNTEgMTYuMDM1IDIwLjU5OCBDMTguNDg1IDI2LjY5NyAxOC40ODUgMjYuNjk3IDIxLjEyNSAyOC4yNSBDMjEuNzQ0IDI4LjQ5OCAyMi4zNjIgMjguNzQ1IDIzIDI5IEMyMyAyOS42NiAyMyAzMC4zMiAyMyAzMSBDMTcuNzc0IDMwLjY4MyAxNC40MzkgMjcuNjk5IDExIDI0IEM5LjQ5MiAyMS41OTYgOC45OTMgMTkuOTQ4IDguNjI5IDE3LjEwNSBDNy44NiAxMy4zMDggNi4zMjggMTEuMzM2IDMuOTM4IDguMzEyIEMwIDMuMzA5IDAgMy4zMDkgMCAwIFogIiBmaWxsPSIjRENBOEE3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NSwyNTgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMC45NzQgMC44MzUgMC45NDggMS42NzEgMC45MjEgMi41MzIgQzAuODM0IDUuNzA0IDAuNzcyIDguODc1IDAuNzI1IDEyLjA0OCBDMC42ODkgMTQuMDY4IDAuNjI1IDE2LjA4NyAwLjU2MSAxOC4xMDUgQzAuNDU1IDI2LjY4NiAxLjU1MyAzMy4wMjggNC43ODkgNDAuOTIyIEM2LjQ2NSA0NS4xODIgNy4zMDQgNDkuNDg5IDggNTQgQzcuMzQgNTQgNi42OCA1NCA2IDU0IEMtMy44OTMgMzcuMTgyIC00LjY2NSAyMC4xMjcgLTQgMSBDLTMuNjcgMSAtMy4zNCAxIC0zIDEgQy0yLjY3IDguMjYgLTIuMzQgMTUuNTIgLTIgMjMgQy0xLjU2MyAxMi4wNjMgLTEuNTYzIDEyLjA2MyAtMS40MzIgOC42MSBDLTEuMzk0IDcuNzE5IC0xLjM1NiA2LjgyOCAtMS4zMTYgNS45MSBDLTEuMjggNC45OTQgLTEuMjQzIDQuMDc3IC0xLjIwNSAzLjEzMyBDLTEgMSAtMSAxIDAgMCBaICIgZmlsbD0iI0Q3ODA4QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzYsMTMwKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjk5IDAuNjYgMS45OCAxIDMgQy0wLjUxMiA1Ljc1IC0wLjUxMiA1Ljc1IC0yLjY4OCA5IEMtNi40MTggMTQuNzYzIC04Ljk4OCAyMC40MTEgLTExIDI3IEMtMTEuMzkyIDI4LjE3NiAtMTEuNzg0IDI5LjM1MSAtMTIuMTg4IDMwLjU2MiBDLTEzLjI0IDM1LjAxNSAtMTMuNjUyIDM5LjQ0NCAtMTQgNDQgQy0xNC4zMyA0NCAtMTQuNjYgNDQgLTE1IDQ0IEMtMTUuMTczIDMyLjQ1OCAtMTUuMTczIDMyLjQ1OCAtMTQuMzc1IDI3LjUgQy0xNCAyNCAtMTQgMjQgLTE1LjE4OCAyMS45MzggQy0xNS40NTYgMjEuMjk4IC0xNS43MjQgMjAuNjU5IC0xNiAyMCBDLTE0Ljc5MSAxNy40MyAtMTMuNTc1IDE1LjMzNSAtMTIgMTMgQy0xMS40NjkgMTIuMTkgLTEwLjkzOCAxMS4zODEgLTEwLjM5MSAxMC41NDcgQy04Ljk0MiA4LjM1NCAtNy40NzggNi4xNzMgLTYgNCBDLTUuNjcgNC42NiAtNS4zNCA1LjMyIC01IDYgQy0xLjEyNSAyLjI1IC0xLjEyNSAyLjI1IDAgMCBaICIgZmlsbD0iI0NBODI4RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTM3LDIwOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzE1LjY0NiA1LjU0OCAyNS41NTEgMjEuNTk3IDM0IDM1IEMzNC41OSAzNS45MzIgMzUuMTgxIDM2Ljg2NCAzNS43ODkgMzcuODI0IEMzNyA0MCAzNyA0MCAzNyA0MiBDMzguMzIgNDIuMzMgMzkuNjQgNDIuNjYgNDEgNDMgQzQxLjExIDQzLjU4IDQxLjIxOSA0NC4xNiA0MS4zMzIgNDQuNzU4IEM0MS40OTEgNDUuNTM5IDQxLjY0OSA0Ni4zMiA0MS44MTIgNDcuMTI1IEM0MS45NjMgNDcuODkxIDQyLjExNCA0OC42NTYgNDIuMjcgNDkuNDQ1IEM0MyA1MiA0MyA1MiA0NC40MDIgNTQuNzkzIEM0Ni4yNTMgNTguNTA5IDQ3LjUxOCA2Mi4yMzMgNDguNzUgNjYuMTg4IEM0OC44NjcgNjYuNTQzIDQ4Ljg2NyA2Ni41NDMgNDkuNDU3IDY4LjM0MiBDNTEuMTIxIDczLjYzNyA1MS4xMjEgNzMuNjM3IDUwIDc3IEM0OS43NzQgNzYuMzYyIDQ5LjU0OSA3NS43MjQgNDkuMzE3IDc1LjA2NyBDMzkuOTk3IDQ4LjkxNSAyOC4wNTYgMjEuNjU4IDUuMDk0IDQuNTg2IEMzLjIyMiAzLjE2OCAxLjYxMSAxLjcwMyAwIDAgWiAiIGZpbGw9IiNBMDUyNUEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM4OCwxMjkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuMzMgMCAwLjY2IDAgMSBDLTQuMjg3IDEuNTM2IC02LjgwMiAwLjExNyAtMTAuNTIzIC0xLjg1NSBDLTE1Ljc3NSAtNC4yODIgLTIxLjQwOCAtNS41ODkgLTI3IC03IEMtMjguMTQzIC03LjI5MSAtMjkuMjg3IC03LjU4MyAtMzAuNDY1IC03Ljg4MyBDLTQxLjU1NCAtMTAuNDA3IC01Mi42NjYgLTEwLjcxOSAtNjQgLTExIEMtNjQgLTExLjMzIC02NCAtMTEuNjYgLTY0IC0xMiBDLTQxLjAxOSAtMTYuNjI2IC0yMC4zMTkgLTEwLjI2NiAwIDAgWiAiIGZpbGw9IiNDRjc5ODQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE5MSw2NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjg1NiAxLjgzNCAwLjcxIDMuNjY3IDAuNTYyIDUuNSBDMC40ODEgNi41MjEgMC40IDcuNTQyIDAuMzE2IDguNTk0IEMwLjEgMTAuOTIyIC0wLjE4NSAxMy4yNDUgLTAuNTI3IDE1LjU1OSBDLTEuMjkgMjEuNTM1IC0xLjE0NyAyNy41NDggLTEuMTI1IDMzLjU2MiBDLTEuMTIzIDM0LjgwMyAtMS4xMjEgMzYuMDQzIC0xLjExOSAzNy4zMjEgQy0xLjA3OSA0NS45MTggLTAuODE1IDU0LjQ0IDAgNjMgQy01LjA1NSA1Ny45NDUgLTUuOTUyIDQ3LjA5NCAtNi4wMzMgNDAuMTg5IEMtNC44MDggOS42MTYgLTQuODA4IDkuNjE2IDAgMCBaICIgZmlsbD0iIzlCNTA1OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDk1LDMwNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjY4MSA1LjI5NyAtMy4yMzggOC4zNDUgLTYuNDA2IDEyLjUgQy04LjA1IDE1LjA3OSAtOC42MTMgMTYuOTkyIC05IDIwIEMtNy4wMiAxOS42NyAtNS4wNCAxOS4zNCAtMyAxOSBDLTMuMzMgMjIuMyAtMy42NiAyNS42IC00IDI5IEMtNC4zMyAyOSAtNC42NiAyOSAtNSAyOSBDLTUgMjYuMzYgLTUgMjMuNzIgLTUgMjEgQy02LjY1IDIxIC04LjMgMjEgLTEwIDIxIEMtMTAuOTY3IDE3Ljg3OCAtMTAuOTkgMTUuNDc5IC0xMC41NjIgMTIuMjUgQy0xMC41MTIgMTEuODUgLTEwLjUxMiAxMS44NSAtMTAuMjU0IDkuODI4IEMtMTAuMTcgOS4yMjUgLTEwLjA4NiA4LjYyMiAtMTAgOCBDLTEwLjk5IDguMzMgLTExLjk4IDguNjYgLTEzIDkgQy0xNS4wMDkgOC43MjQgLTE3LjAxMiA4LjM5OCAtMTkgOCBDLTE5IDYuMzUgLTE5IDQuNyAtMTkgMyBDLTE4LjM0IDIuNjcgLTE3LjY4IDIuMzQgLTE3IDIgQy0xNyAzLjY1IC0xNyA1LjMgLTE3IDcgQy0xNi4xMDggNi40OTUgLTE1LjIxNiA1Ljk4OSAtMTQuMjk3IDUuNDY5IEMtMTMuMTE1IDQuODEyIC0xMS45MzMgNC4xNTYgLTEwLjc1IDMuNSBDLTEwLjE2MyAzLjE2NiAtOS41NzcgMi44MzIgLTguOTczIDIuNDg4IEMtNS42MTQgMC42MzkgLTMuOTM0IDAgMCAwIFogIiBmaWxsPSIjQzU3QjgzIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4OTAsMjIyKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwIDEuMzIgMCAyIDAgQzIuMDYxIDAuNjM4IDIuMTIxIDEuMjc2IDIuMTg0IDEuOTM0IEMyLjI2NyAyLjc2IDIuMzUxIDMuNTg2IDIuNDM4IDQuNDM4IEMyLjUxOSA1LjI2MSAyLjYgNi4wODUgMi42ODQgNi45MzQgQzMgOSAzIDkgNCAxMCBDNC4wNzMgMTIuODYzIDQuMDkyIDE1LjcwMSA0LjA2MiAxOC41NjIgQzQuMDU4IDE5LjM2OSA0LjA1MyAyMC4xNzUgNC4wNDkgMjEuMDA2IEM0LjAzNyAyMy4wMDQgNC4wMTkgMjUuMDAyIDQgMjcgQzMuMzQgMjcgMi42OCAyNyAyIDI3IEMxLjY3IDI0LjM2IDEuMzQgMjEuNzIgMSAxOSBDMC42NyAyMS45NyAwLjM0IDI0Ljk0IDAgMjggQy0yIDI3IC0yIDI3IC00IDI0IEMtNCAyMy4wMSAtNCAyMi4wMiAtNCAyMSBDLTQuNjYgMjEgLTUuMzIgMjEgLTYgMjEgQy02IDE4LjAzIC02IDE1LjA2IC02IDEyIEMtNS42NyAxMi42NiAtNS4zNCAxMy4zMiAtNSAxNCBDLTQuNjcgMTMuMzQgLTQuMzQgMTIuNjggLTQgMTIgQy0zLjAxIDExLjY3IC0yLjAyIDExLjM0IC0xIDExIEMtMC42NyA3LjM3IC0wLjM0IDMuNzQgMCAwIFogIiBmaWxsPSIjQkQ2Qjc5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MDksMjU0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjk5IDAuNjYgMS45OCAxIDMgQzEuNjYgMyAyLjMyIDMgMyAzIEMzIDIuMzQgMyAxLjY4IDMgMSBDMy45OSAwLjY3IDQuOTggMC4zNCA2IDAgQzQuMTA1IDYuNTE4IDEuNDgyIDEyLjE3OCAtMiAxOCBDLTMuMzIgMTcuNjcgLTQuNjQgMTcuMzQgLTYgMTcgQy02IDE3LjY2IC02IDE4LjMyIC02IDE5IEMtNi43NDIgMTkuMjY4IC03LjQ4NSAxOS41MzYgLTguMjUgMTkuODEyIEMtMTAuODY2IDIwLjk0MiAtMTIuODAyIDIyLjIwOSAtMTUgMjQgQy0xNSAyMSAtMTUgMjEgLTEzLjY4OCAxOS41IEMtMTIuNTYyIDE4LjUgLTExLjQzOCAxNy41IC0xMC4zMTIgMTYuNSBDLTkgMTUgLTkgMTUgLTkgMTIgQy04LjAxIDExLjY3IC03LjAyIDExLjM0IC02IDExIEMtNC4zOTUgOC40OTYgLTQuMzk1IDguNDk2IC0yLjgxMiA1LjQzOCBDLTIuNTQ4IDQuOTMyIC0yLjU0OCA0LjkzMiAtMS4yMDcgMi4zNzEgQy0wLjgwOSAxLjU4OSAtMC40MSAwLjgwNiAwIDAgWiAiIGZpbGw9IiNFRkExQTkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkxNiwxNTUpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjEzIDQuMzE5IDkuMDgyIDkuMjc0IDEwLjUxOSAxNi42NjkgQzExLjA0OSAyMC4zMzcgMTEuMjkgMjMuOTgxIDExLjQ2NSAyNy42OCBDMTEuNTQzIDI5LjE4MiAxMS42MjIgMzAuNjg1IDExLjcwMSAzMi4xODggQzExLjgxOSAzNC41MTUgMTEuOTM2IDM2Ljg0MiAxMi4wNSAzOS4xNjkgQzEyLjc5NiA1NC4yNjggMTQuNTk3IDY5LjA3MyAxNyA4NCBDMTUgODMgMTUgODMgMTQuMjE5IDgwLjk4IEMxMC4xMjggNjUuMDg0IDkuNzIgNDguNjg3IDkuNTE3IDMyLjM1MiBDOS4yOTkgMjIuMTQ4IDguNDA1IDEyLjI2NSAyIDQgQzEuMzA2IDIuNjgxIDAuNjI1IDEuMzU0IDAgMCBaICIgZmlsbD0iIzlENUI1RSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzM4LDE1MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMxLjcyOSA0Ljg1MiAtMC4xOTEgOC42OSAtNCAxMiBDLTUuMjk1IDEyLjYwMSAtNi42MSAxMy4xNjIgLTcuOTM4IDEzLjY4OCBDLTEyLjg3NyAxNS44NjQgLTE0LjM5NCAxOS43MDggLTE2LjU3OCAyNC40NDEgQy0xOC4wNzYgMjcuMTM3IC0xOS40MjMgMjguMzY0IC0yMiAzMCBDLTIwLjc5OCAyNS45NTUgLTE5LjI2OCAyMi4wNyAtMTcuNjI1IDE4LjE4OCBDLTE3LjIyNSAxNy4yMzIgLTE2LjgyNiAxNi4yNzcgLTE2LjQxNCAxNS4yOTMgQy0xNSAxMyAtMTUgMTMgLTEyLjkxNCAxMi4zMDUgQy0xMi4yODIgMTIuMjA0IC0xMS42NTEgMTIuMTA0IC0xMSAxMiBDLTkuNzUgOS45MzggLTkuNzUgOS45MzggLTkgOCBDLTguMDEgOCAtNy4wMiA4IC02IDggQy02IDcuMzQgLTYgNi42OCAtNiA2IEMtNC4zNzYgNC4yOTIgLTIuNzA4IDIuNjI0IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNFN0I0QjUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg3MCwyNDgpIi8+DQo8cGF0aCBkPSJNMCAwIEMxMC41MzEgMS4yODMgMTguNTEzIDEyLjQzMSAyNC44ODMgMjAuMTggQzI3IDIzIDI3IDIzIDI4IDI2IEMyNy4wMSAyNi4zMyAyNi4wMiAyNi42NiAyNSAyNyBDMjQuNjI1IDI2LjQ4MSAyNC4yNSAyNS45NjEgMjMuODYzIDI1LjQyNiBDMTkuMjIyIDE5LjEwMSAxNC42NjQgMTQuMjU0IDggMTAgQzUuNjI1IDguMzc1IDUuNjI1IDguMzc1IDQgNyBDNCA2LjM0IDQgNS42OCA0IDUgQzMuMDEgNC42NyAyLjAyIDQuMzQgMSA0IEMwLjMxMiAxLjkzOCAwLjMxMiAxLjkzOCAwIDAgWiAiIGZpbGw9IiNGNkJEQzAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM4NywxMzEpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC45OSAwLjk5IC0xLjk4IDEuOTggLTMgMyBDLTIuNjcgMy42NiAtMi4zNCA0LjMyIC0yIDUgQy0yLjk5OSA1LjQ3MSAtMy45OTggNS45NDEgLTUuMDI3IDYuNDI2IEMtNi4zMzEgNy4wNTQgLTcuNjM0IDcuNjgzIC04LjkzOCA4LjMxMiBDLTkuNTk3IDguNjIxIC0xMC4yNTYgOC45MyAtMTAuOTM2IDkuMjQ4IEMtMTIuNjYzIDEwLjA5IC0xNC4zMzYgMTEuMDM5IC0xNiAxMiBDLTE2LjMzIDEyLjk5IC0xNi42NiAxMy45OCAtMTcgMTUgQy0xOC4zMiAxNS4xNjUgLTE4LjMyIDE1LjE2NSAtMjUgMTYgQy0yNC42NyAxNS4zNCAtMjQuMzQgMTQuNjggLTI0IDE0IEMtMjQuOTkgMTMuMzQgLTI1Ljk4IDEyLjY4IC0yNyAxMiBDLTI1LjM3OCAxMS40NyAtMjMuNzUyIDEwLjk1MSAtMjIuMTI1IDEwLjQzOCBDLTIxLjIyIDEwLjE0NyAtMjAuMzE1IDkuODU3IC0xOS4zODMgOS41NTkgQy0xNyA5IC0xNyA5IC0xNSAxMCBDLTE1IDkuMzQgLTE1IDguNjggLTE1IDggQy0xNC4wMSA3LjM0IC0xMy4wMiA2LjY4IC0xMiA2IEMtMTIuNTU3IDYuMjE3IC0xMy4xMTQgNi40MzMgLTEzLjY4OCA2LjY1NiBDLTE5LjA1MiA4LjYxNCAtMjMuMjk5IDkuMzExIC0yOSA5IEMtMjYuODUzIDYuODUzIC0yNS45MjIgNi40NTcgLTIzIDYgQy0yMi4zNCA2LjMzIC0yMS42OCA2LjY2IC0yMSA3IEMtMjAuNjcgNi4zNCAtMjAuMzQgNS42OCAtMjAgNSBDLTE5LjM0IDUuMzMgLTE4LjY4IDUuNjYgLTE4IDYgQy0xNy42NyA1LjM0IC0xNy4zNCA0LjY4IC0xNyA0IEMtMTQuNjk1IDMuMzYyIC0xMi4zODUgMi45OCAtMTAuMDMxIDIuNTYyIEMtOS4zNjEgMi4zNzcgLTguNjkxIDIuMTkxIC04IDIgQy03LjY3IDEuMzQgLTcuMzQgMC42OCAtNyAwIEMtMi41MjUgLTEuMjYyIC0yLjUyNSAtMS4yNjIgMCAwIFogIiBmaWxsPSIjRUJEM0Q0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNTksMjM1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzIuNDkgMy42MjcgMi44NTEgNi4xNjEgMy4xMjUgOC44MTIgQzMuMTY2IDkuMjAyIDMuMTY2IDkuMjAyIDMuMzc2IDExLjE3MSBDNC4zODkgMjEuMjU2IDQuMDUxIDMwLjY0OCAyLjY4OCA0MC42ODggQzIuNTcgNDEuNTY3IDIuNDUyIDQyLjQ0NiAyLjMzMSA0My4zNTMgQzEuNDc3IDQ5LjE1NSAwLjA0MyA1NC41MDQgLTIgNjAgQy0yLjY2IDYwIC0zLjMyIDYwIC00IDYwIEMtMy43MSA1OC41MjEgLTMuNDE4IDU3LjA0MSAtMy4xMjUgNTUuNTYyIEMtMi45NjMgNTQuNzM5IC0yLjggNTMuOTE1IC0yLjYzMyA1My4wNjYgQy0yLjI4OCA1MS4zOTcgLTEuOTMxIDQ5LjcyOSAtMS41MDggNDguMDc4IEMtMC4wODcgNDIuMzU2IDAuMjY3IDM3LjAzMiAwLjE5NSAzMS4xNTIgQzAuMTkyIDMwLjI1NSAwLjE5IDI5LjM1OCAwLjE4NyAyOC40MzMgQzAuMTc2IDI1LjYwMSAwLjE1MSAyMi43NjkgMC4xMjUgMTkuOTM4IEMwLjExNSAxOC4wMDMgMC4xMDYgMTYuMDY5IDAuMDk4IDE0LjEzNSBDMC4wNzYgOS40MjMgMC4wNDEgNC43MTIgMCAwIFogIiBmaWxsPSIjQjE4MTg4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5NTQsMTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMy43NDEgMi40OTQgMy42MzQgMy43OTYgNSA4IEM2LjQ3NCAxMC45MzcgOC4xMTYgMTMuNzc1IDkuNzUgMTYuNjI1IEMxMC42NTQgMTguMjMxIDExLjU1NiAxOS44MzggMTIuNDU3IDIxLjQ0NSBDMTIuODk0IDIyLjIyNCAxMy4zMyAyMy4wMDMgMTMuNzggMjMuODA2IEMxOS43OTEgMzQuNjE2IDI0LjIxNSA0My45NyAyNC4zMTIgNTYuNDM4IEMyNC4zMTggNTcuMTM2IDI0LjMyNCA1Ny44MzUgMjQuMzMgNTguNTU2IEMyNC4yNzcgNjIuMjM4IDI0LjA5MyA2My44NjEgMjIgNjcgQzIxLjk4NiA2NS44MDIgMjEuOTcyIDY0LjYwNSAyMS45NTcgNjMuMzcxIEMyMS41NDYgNDYuMjI0IDE2Ljc5NiAzMy41NSA4LjEzNCAxOC45MjcgQzYuMzUgMTUuODk1IDQuNjM2IDEyLjgzMSAyLjkzOCA5Ljc1IEMyLjY1MyA5LjI0MiAyLjY1MyA5LjI0MiAxLjIxNSA2LjY3MiBDMCA0IDAgNCAwIDAgWiAiIGZpbGw9IiNCMzdFODUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDI3LDE4NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMS4zMiAwLjY2IDIuNjQgMSA0IEMyLjk4IDMuNjcgNC45NiAzLjM0IDcgMyBDNyAzLjY2IDcgNC4zMiA3IDUgQzUuNjggNSA0LjM2IDUgMyA1IEM1LjAxNyA5Ljg1MiA4LjQ0OSAxMS42ODUgMTMgMTQgQzE2IDE0LjgxMiAxNiAxNC44MTIgMTggMTUgQzE4IDE1LjY2IDE4IDE2LjMyIDE4IDE3IEMxOC44NjYgMTYuNjcgMTkuNzMzIDE2LjM0IDIwLjYyNSAxNiBDMjMuOTU3IDE1LjAxMyAyNi41NTIgMTQuODM2IDMwIDE1IEMzMCAxNS42NiAzMCAxNi4zMiAzMCAxNyBDMjAuNTQ1IDE5Ljc2NCAxMi44MyAxOS4xNzYgMy44MTIgMTUuMjMgQzAuNDk2IDEyLjk3OSAwLjA1IDEwLjI2MSAtMC42ODggNi40MzggQy0xIDMgLTEgMyAwIDAgWiAiIGZpbGw9IiNFM0IwQUYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExNCwyNjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjYyMyAyLjAyMSA2LjQxNyA0LjIyOSA5LjM3NSA3LjEyNSBDMjQuNDE4IDIwLjg5IDQyLjM4NSAyNy43NzcgNjIuNSAyOS4xMjUgQzYzLjcwNCAyOS4yMTEgNjQuOTA4IDI5LjI5OCA2Ni4xNDggMjkuMzg3IEM2OS4wOTkgMjkuNTk3IDcyLjA0OSAyOS44MDIgNzUgMzAgQzc1IDMwLjMzIDc1IDMwLjY2IDc1IDMxIEM0Ny42NzggMzIuMDYyIDI5LjMgMjYuNDg4IDggOSBDNy41NzIgOC42NDkgNy41NzIgOC42NDkgNS40MDYgNi44NzUgQzEuNDAzIDMuNDkyIDEuNDAzIDMuNDkyIDAgMiBDMCAxLjM0IDAgMC42OCAwIDAgWiAiIGZpbGw9IiNCNjY2NkQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIzNiwxMDEpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjIxNiAyLjQzMiAwLjk5NCAzLjYwMyAwLjczIDYuMjg5IEMwLjY0NiA3LjE0OSAwLjU2MiA4LjAwOSAwLjQ3NSA4Ljg5NSBDMC40MjcgOS4zNDUgMC40MjcgOS4zNDUgMC4xODggMTEuNjI1IEMwLjEwNCAxMi41MDMgMC4wMjEgMTMuMzgxIC0wLjA2NCAxNC4yODUgQy0wLjQ3MSAxOC4yNzUgLTAuOTU0IDIyLjExNyAtMi4wMDQgMjUuOTkyIEMtMy4yOTMgMzAuNzY3IC0zLjY4OSAzNS41ODYgLTQuMTI1IDQwLjUgQy00LjE2OCA0MC45NTkgLTQuMTY4IDQwLjk1OSAtNC4zODcgNDMuMjgxIEMtNC41OTcgNDUuNTIgLTQuODAxIDQ3Ljc2IC01IDUwIEMtNS4zMyA1MCAtNS42NiA1MCAtNiA1MCBDLTkuMTM3IDM0LjQ0NiAtOS4xMzcgMzQuNDQ2IC01LjQ0OSAyNi43NzMgQy0zLjcxOSAyMi44NDMgLTMuNzU5IDE5LjE2NyAtNCAxNC45MzggQy00LjMwOCA5LjUxNyAtMy44OTEgNS43NDggLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0Y2QjlCOSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTI3LDUyMSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxIDUuMjggMSAxMC41NiAxIDE2IEMyLjMyIDE2IDMuNjQgMTYgNSAxNiBDNSAxNS4wMSA1IDE0LjAyIDUgMTMgQzUuNjYgMTMgNi4zMiAxMyA3IDEzIEM2LjgzNSAxNC4xOTYgNi42NyAxNS4zOTMgNi41IDE2LjYyNSBDNi4xNTkgMTkuMjg5IDYgMjEuNzM2IDYgMjQuNDM4IEM2IDI1LjI4MyA2IDI2LjEyOSA2IDI3IEM1LjY3IDI3LjMzIDUuMzQgMjcuNjYgNSAyOCBDNC43NjEgMzUuNTIyIDQuNzYxIDM1LjUyMiA2IDM4IEM0LjM1IDM4IDIuNyAzOCAxIDM4IEMtMC41ODYgMzQuODI3IC0wLjEyMSAzMS40MTIgLTAuMDk4IDI3LjkzIEMtMC4wOTYgMjcuMTMzIC0wLjA5NSAyNi4zMzcgLTAuMDkzIDI1LjUxNyBDLTAuMDg4IDIyLjk3IC0wLjA3NSAyMC40MjIgLTAuMDYyIDE3Ljg3NSBDLTAuMDU3IDE2LjE1IC0wLjA1MyAxNC40MjQgLTAuMDQ5IDEyLjY5OSBDLTAuMDM4IDguNDY2IC0wLjAyMSA0LjIzMyAwIDAgWiAiIGZpbGw9IiNGMkFFQjEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ0Niw2MDYpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjM5MiAwLjAwNCAyLjc4NCAwLjAwOSA0LjE3NiAwLjAxNiBDNC44NzIgMC4wMTcgNS41NjcgMC4wMTggNi4yODQgMC4wMTkgQzE4LjI0IDAuMDUxIDMwLjE4MiAwLjU2NiA0MS44NjQgMy4zMjkgQzQyLjAyOSAzLjY1OSA0Mi4wMjkgMy42NTkgNDIuODY0IDUuMzI5IEM0MC4wMyA1LjM1NiAzNy4xOTcgNS4zNzYgMzQuMzY0IDUuMzkxIEMzMy45NjggNS4zOTUgMzMuOTY4IDUuMzk1IDMxLjk2NSA1LjQxNyBDMjYuODM2IDUuNDM4IDIxLjk0IDUuMDY4IDE2Ljg2NCA0LjMyOSBDMTYuODY0IDMuNjY5IDE2Ljg2NCAzLjAwOSAxNi44NjQgMi4zMjkgQzcuMjk0IDIuMzI5IC0yLjI3NiAyLjMyOSAtMTIuMTM2IDIuMzI5IEMtOC44MDUgLTEuMDAyIC00LjUzMSAwLjAzMiAwIDAgWiAiIGZpbGw9IiNBRDc4N0QiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ4MC4xMzYyMzA0Njg3NSwxNy42NzEzODY3MTg3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC4zMyAwIDAuNjYgMCAxIEMtMC42NTEgMC45ODggLTEuMzAzIDAuOTc3IC0xLjk3NCAwLjk2NSBDLTIzLjU0IDAuNzU0IC00NC4yMTYgNC4zOTMgLTYyLjg3NSAxNS43NSBDLTY1IDE3IC02NSAxNyAtNjcgMTcgQy02NyAxNi4wMSAtNjcgMTUuMDIgLTY3IDE0IEMtNDQuMzIxIDIuNDI2IC0yNS4yNiAtMC45ODcgMCAwIFogIiBmaWxsPSIjREE4NDhGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNDksNTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMzIDEgMyAxIDQgMyBDNC4wNzEgNS4zNzQgNC4wODQgNy43NSA0LjA2MiAxMC4xMjUgQzQuMDUzIDExLjQwNiA0LjA0NCAxMi42ODggNC4wMzUgMTQuMDA4IEM0LjAyNCAxNC45OTUgNC4wMTIgMTUuOTgzIDQgMTcgQzQuNjYgMTcgNS4zMiAxNyA2IDE3IEM2LjIzNiAyMi43NzggNS44NjggMjcuNTEzIDQgMzMgQzMuMDEgMzIuMzQgMi4wMiAzMS42OCAxIDMxIEMwLjU2OCAyNy45MjcgMC41NjggMjcuOTI3IDAuNDg4IDI0LjAyMyBDMC40NyAyMy4zMzggMC40NTIgMjIuNjUzIDAuNDM0IDIxLjk0NyBDMC4zOCAxOS43NTYgMC4zNDYgMTcuNTY2IDAuMzEyIDE1LjM3NSBDMC4yNzkgMTMuODkxIDAuMjQ1IDEyLjQwNiAwLjIwOSAxMC45MjIgQzAuMTI0IDcuMjgxIDAuMDU3IDMuNjQxIDAgMCBaICIgZmlsbD0iI0QyN0I4NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTM4LDEyOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjQzNSA4LjE0OSAtMS4xNDMgMTUuOTY2IC0yLjg3NSAyMy45MzggQy00LjkxMSAzMy40NjcgLTYuNzk0IDQyLjk2NCAtOC4wNjIgNTIuNjI5IEMtOC4zMTMgNTQuNDI5IC04LjY0NyA1Ni4yMTcgLTkgNTggQy05LjMzIDU4LjE2NSAtOS4zMyA1OC4xNjUgLTExIDU5IEMtMTEuMjg2IDUxLjMyNyAtMTAuMjA5IDQ0LjIyMyAtOC44MTIgMzYuNjg4IEMtOC41OSAzNS40NjMgLTguMzY3IDM0LjIzOSAtOC4xMzggMzIuOTc3IEMtMy4xODEgNi4zNjIgLTMuMTgxIDYuMzYyIDAgMCBaICIgZmlsbD0iI0E5N0U4MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQ1LDUwOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzcuNTkgMCAxNS4xOCAwIDIzIDAgQzIzLjMzIDEuNjUgMjMuNjYgMy4zIDI0IDUgQzE1Ljc1IDUgNy41IDUgLTEgNSBDLTAuNjcgMy4zNSAtMC4zNCAxLjcgMCAwIFogIiBmaWxsPSIjRDk3RTg3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NzcsNjE3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzMuNTMgOC4zMTQgNS4zMjMgMTYuMjczIDUgMjUgQzQuMzQgMjUuMzMgMy42OCAyNS42NiAzIDI2IEMyLjE3OSAyNC42MDkgMS4zNjggMjMuMjEyIDAuNTYyIDIxLjgxMiBDMC4xMSAyMS4wMzUgLTAuMzQyIDIwLjI1OCAtMC44MDkgMTkuNDU3IEMtMi44NTcgMTUuMjMzIC0zLjEyNCAxMS4zMzIgLTMuMDYyIDYuNjg4IEMtMy4wNTMgNS44MDQgLTMuMDQ0IDQuOTIxIC0zLjAzNSA0LjAxMiBDLTMuMDI0IDMuMzQ4IC0zLjAxMiAyLjY4NCAtMyAyIEMtMi4zNCAyIC0xLjY4IDIgLTEgMiBDLTAuNjcgMS4zNCAtMC4zNCAwLjY4IDAgMCBaICIgZmlsbD0iI0U2QjVCNSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzQ5LDI1NCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzQuMDQyIDEuNDk3IDcuMDE0IDQuMiA5IDggQzkuMTA1IDkuOTczIDkuMTA1IDkuOTczIDguOTM4IDEyLjEyNSBDOC40MTQgMjAuNDg4IDE0LjI2IDI4LjQzNyAxOSAzNSBDMTUuMTg5IDMzLjUzMiAxMy44NjMgMzEuNjMyIDExLjg3NSAyOC4xMjUgQzExLjM3NyAyNy4yNjEgMTAuODggMjYuMzk4IDEwLjM2NyAyNS41MDggQzkuOTE2IDI0LjY4IDkuNDY1IDIzLjg1MyA5IDIzIEM4LjYxMSAyMi4zMTcgOC4yMjEgMjEuNjM0IDcuODIgMjAuOTMgQzcgMTkgNyAxOSA3IDE1IEM1LjY4IDE1LjMzIDQuMzYgMTUuNjYgMyAxNiBDMi40OTYgMTMuODk3IDEuOTk3IDExLjc5MiAxLjUgOS42ODggQzEuMzYxIDkuMTAyIDEuMzYxIDkuMTAyIDAuNjU2IDYuMTM3IEMwIDMgMCAzIDAgMCBaICIgZmlsbD0iI0ExNTM2MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzIsMjM0KSIvPg0KPHBhdGggZD0iTTAgMCBDLTIuMDQ3IDEuMDM0IC00LjA3OSAyLjAzNCAtNi4xODggMi45MzggQy04IDQgLTggNCAtOSA3IEMtMTEuMzEgNy4zMyAtMTMuNjIgNy42NiAtMTYgOCBDLTE1LjY3IDYuNjggLTE1LjM0IDUuMzYgLTE1IDQgQy0xNy42NCA0LjE2NSAtMTcuNjQgNC4xNjUgLTMxIDUgQy0zMC4wMSA1LjY2IC0yOS4wMiA2LjMyIC0yOCA3IEMtMjkgOCAtMjkgOCAtMzIuMDYyIDguMDYyIEMtMzMuMDMyIDguMDQyIC0zNC4wMDEgOC4wMjEgLTM1IDggQy0zNC42ODggNi4xMjUgLTM0LjY4OCA2LjEyNSAtMzQgNCBDLTMwLjkxMSAxLjk0IC0yOS43NzYgMS42NzUgLTI2LjIxMSAxLjM2NyBDLTI1Ljc0IDEuMzI1IC0yNS43NCAxLjMyNSAtMjMuMzU1IDEuMTEzIEMtMjIuMzcyIDEuMDM1IC0yMS4zODggMC45NTYgLTIwLjM3NSAwLjg3NSBDLTE5LjQxNSAwLjc4OSAtMTguNDU0IDAuNzAyIC0xNy40NjUgMC42MTMgQy0xMS42MjEgMC4xMTQgLTUuODY0IC0wLjA4NSAwIDAgWiAiIGZpbGw9IiNDQjgwOEEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg3MiwxOTApIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC4yNzEgMC4xMzMgLTAuMjcxIDAuMTMzIC0xLjY0NSAwLjgwNSBDLTIuMzYgMS4xNTggLTMuMDc1IDEuNTExIC0zLjgxMiAxLjg3NSBDLTQuNTIgMi4yMjMgLTUuMjI4IDIuNTcxIC01Ljk1NyAyLjkzIEMtOCA0IC04IDQgLTExIDYgQy0xNS44MTkgNy42NjggLTE5LjkxIDguMjA4IC0yNSA4IEMtMjUgNy4zNCAtMjUgNi42OCAtMjUgNiBDLTMwLjYxIDUuNjcgLTM2LjIyIDUuMzQgLTQyIDUgQy0zNy44NjggMS45MDEgLTM3LjQ1MSAxLjYzMyAtMzIuNzExIDEuODEyIEMtMzEuNjg2IDEuODM2IC0zMC42NjEgMS44NTkgLTI5LjYwNSAxLjg4MyBDLTI3LjQ3NSAxLjk2IC0yNS4zNDUgMi4wMzggLTIzLjIxNSAyLjExNyBDLTE2Ljk5NSAyLjI1NyAtMTEuOTg5IDEuNzYxIC02LjE0MyAtMC40NDEgQy0zLjcwNCAtMS4wNzcgLTIuMzU3IC0wLjgwOCAwIDAgWiAiIGZpbGw9IiNDQzc5ODIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMzMywxMjgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDLTAuNzg4IDQuNDM5IC00LjY3IDUuOTQzIC04LjU5IDcuNzU4IEMtOS4zMzEgOC4xMDYgLTEwLjA3MiA4LjQ1NSAtMTAuODM1IDguODE0IEMtMTIuNCA5LjU0OCAtMTMuOTY2IDEwLjI3OSAtMTUuNTMzIDExLjAwNyBDLTE3LjkyOSAxMi4xMjEgLTIwLjMxOSAxMy4yNDUgLTIyLjcwOSAxNC4zNzEgQy0yNC4yMzEgMTUuMDg0IC0yNS43NTQgMTUuNzk2IC0yNy4yNzcgMTYuNTA4IEMtMjcuOTkxIDE2Ljg0MyAtMjguNzA1IDE3LjE3OSAtMjkuNDQgMTcuNTI0IEMtMzIuNjAyIDE4Ljk4OCAtMzUuNjA0IDIwLjIyOSAtMzkgMjEgQy0zOSAyMC4zNCAtMzkgMTkuNjggLTM5IDE5IEMtMzUuNTg0IDE3LjA0IC0zMi4xNjcgMTUuMDgyIC0yOC43NSAxMy4xMjUgQy0yNy43ODIgMTIuNTY5IC0yNi44MTQgMTIuMDE0IC0yNS44MTYgMTEuNDQxIEMtMjQuODgyIDEwLjkwNiAtMjMuOTQ3IDEwLjM3MSAtMjIuOTg0IDkuODIgQy0yMi4xMjYgOS4zMjggLTIxLjI2NyA4LjgzNiAtMjAuMzgyIDguMzI5IEMtMTQuNDE1IDUgLTE0LjQxNSA1IC0xMiA1IEMtOC43MDQgNC4wMjYgLTUuODA2IDIuODk5IC0yLjc1IDEuMzEyIEMtMS44NDIgMC44NzkgLTAuOTM1IDAuNDQ2IDAgMCBaICIgZmlsbD0iI0Y3REJEQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzEzLDIxNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuMjcgNS4yNyA2LjI3MiAxNi41OTUgNi4zNzUgMjMuODEyIEM2LjIyNCAyOC40MjcgNS41NiAzMi42ODQgNC41MTIgMzcuMTY4IEMzLjM5MiA0My4zNjMgMy4yOTYgNDkuNzIxIDMgNTYgQzIuMzQgNTUuNjcgMS42OCA1NS4zNCAxIDU1IEMwLjY1NCA0MS44NDcgMC42NTQgNDEuODQ3IDIgMzUuMzc1IEMzLjg5MyAyNi4wNzMgMy4zMiAxNy44MDUgMC43NTQgOC42OTEgQzAuMDM3IDYuMTMxIC0wLjU5NyAzLjYyOCAtMSAxIEMtMC42NyAwLjY3IC0wLjM0IDAuMzQgMCAwIFogIiBmaWxsPSIjQTA1MzVDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0OTUsMzcxKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzEuNzc2IDEuMTg4IDEuNzc2IDEuMTg4IDAuNjQ1IDIuMTM3IEMwLjM0MiAyLjM5MyAwLjM0MiAyLjM5MyAtMS4xODggMy42ODggQy0xLjc3OSA0LjE4NiAtMi4zNzEgNC42ODUgLTIuOTggNS4xOTkgQy00LjQ5MyA2LjU0OCAtNS45NDUgNy45NjQgLTcuMzYzIDkuNDEgQy0xNS4wNTMgMTYuOTYzIC0yNC4zMzIgMjMuMDM1IC0zMy4yMjMgMjkuMDkgQy0zNS41MjggMzAuNjc1IC0zNy43NzggMzIuMyAtNDAgMzQgQy00MC42NiAzMy42NyAtNDEuMzIgMzMuMzQgLTQyIDMzIEMtMzcuMzQ1IDI3Ljg2NCAtMzEuODA1IDIzLjc2NyAtMjYgMjAgQy0yNS4zNCAyMCAtMjQuNjggMjAgLTI0IDIwIEMtMjQgMTkuMzQgLTI0IDE4LjY4IC0yNCAxOCBDLTIyLjI5NiAxNi43NjcgLTIwLjUzMyAxNS42MTYgLTE4Ljc1IDE0LjUgQy0xMi4wNDYgMTAuMTU4IC02LjAzMyA1LjIyIDAgMCBaICIgZmlsbD0iI0VDQ0JDQyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQwLDE5MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzUxIC0wLjAwNyAwLjM1MSAtMC4wMDcgMi4xMjUgLTAuMDQzIEM0IDAuMTg4IDQgMC4xODggNiAyLjE4OCBDNiAzLjUwOCA2IDQuODI4IDYgNi4xODggQzIuMzIzIDkuNTA5IC0xLjI5NiA5LjUzOCAtNi4wMTIgOS41ODYgQy04IDkuMTg4IC04IDkuMTg4IC0xMCA2LjE4OCBDLTUuMjc4IDAuMDQ5IC01LjI3OCAwLjA0OSAwIDAgWiAiIGZpbGw9IiNGOUNGQ0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ1OCw0MS44MTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDNSA1IDUgNSA2LjU2MiA2Ljc1IEM4LjMwNSA4LjI2NSA5Ljc0OSA4LjYxMiAxMiA5IEMxMi4zMyA4LjM0IDEyLjY2IDcuNjggMTMgNyBDMTcuODM4IDcuNDE1IDE5Ljg1NiA5LjQyIDIzIDEzIEMyMy4zMyAxMy42NiAyMy42NiAxNC4zMiAyNCAxNSBDMjIuNjggMTQuNjcgMjEuMzYgMTQuMzQgMjAgMTQgQzIwIDEzLjM0IDIwIDEyLjY4IDIwIDEyIEMxOC42OCAxMS42NyAxNy4zNiAxMS4zNCAxNiAxMSBDMTguMDk2IDE1LjA2MiAyMC4wMTcgMTYuOTc3IDI0IDE5LjE4OCBDMjQuODY2IDE5LjY3NiAyNS43MzMgMjAuMTY1IDI2LjYyNSAyMC42NjggQzI3LjQwOSAyMS4xMDggMjguMTkyIDIxLjU0NyAyOSAyMiBDMjkuOTkgMjIuNjYgMzAuOTggMjMuMzIgMzIgMjQgQzI0LjAzMSAyMy4zNjIgMTkuNjg5IDE5LjY1NCAxMy45MzQgMTQuNTc4IEMxMS4xMjYgMTIuMjg3IDguMDk0IDEwLjM5NyA1LjAxNiA4LjQ5MiBDMi44MDcgNi44NTcgMS40MzggNS4zMzggMCAzIEMwIDIuMDEgMCAxLjAyIDAgMCBaICIgZmlsbD0iI0NDOUY5RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTYsMjgwKSIvPg0KPHBhdGggZD0iTTAgMCBDMi4zNzUgMC4wNjIgMi4zNzUgMC4wNjIgNSAxIEM4LjgxOCA2LjA0NSA5LjE5NCAxMi44MjcgOSAxOSBDOC4zNCAxOS42NiA3LjY4IDIwLjMyIDcgMjEgQzYuNjcgMjAuMDEgNi4zNCAxOS4wMiA2IDE4IEM1LjAxIDE4IDQuMDIgMTggMyAxOCBDMS4xMzMgOS42ODIgMS4xMzMgOS42ODIgMC40MzggNi4xMjUgQzAgNCAwIDQgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0UyOThBMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTEzLDEwNCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMyLjAxNiA4LjgwOCAtMS43ODggMTUuNTA0IC02LjgyOCAyMi41NTkgQy0xMS40MzYgMjguMTEyIC0xNi42MzQgMzEuNjczIC0yMyAzNSBDLTIyLjQzNSAzMS41NiAtMjEuNDM0IDMwLjEyNiAtMTguNzUgMjcuOTM4IEMtMTguMTY3IDI3LjQ1MiAtMTcuNTg1IDI2Ljk2NiAtMTYuOTg0IDI2LjQ2NSBDLTE1IDI1IC0xNSAyNSAtMTIuNTYyIDIzLjkxIEMtOC42MDQgMjAuOTU5IC03LjIxIDE2Ljk0MSAtNS4yNSAxMi41IEMtNC44NTIgMTEuNjMyIC00LjQ1MyAxMC43NjUgLTQuMDQzIDkuODcxIEMtMi41NTQgNi42MDUgLTEuMTM2IDMuNDA4IDAgMCBaICIgZmlsbD0iI0U2OEU5OSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTI1LDE1NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNTMzIDQuNDYzIDIuMzMyIDguMzUzIDIuMzEyIDEzLjM3NSBDMi4zMjkgMTQuMjEzIDIuMzQ1IDE1LjA1MSAyLjM2MSAxNS45MTQgQzIuMzY1IDIxLjA1IDEuNzcxIDI0LjUxMSAtMSAyOSBDLTMuMDY3IDI1Ljg5OSAtMy4yNDUgMjUuMjcxIC0zLjE5NSAyMS43NyBDLTMuMTg5IDIwLjk2NyAtMy4xODIgMjAuMTY1IC0zLjE3NiAxOS4zMzggQy0zLjE1OSAxOC41MDUgLTMuMTQyIDE3LjY3MSAtMy4xMjUgMTYuODEyIEMtMy4xMTYgMTUuOTY4IC0zLjEwNyAxNS4xMjMgLTMuMDk4IDE0LjI1MiBDLTMuMDc0IDEyLjE2OCAtMy4wMzggMTAuMDg0IC0zIDggQy0zLjY2IDguNjYgLTQuMzIgOS4zMiAtNSAxMCBDLTUuMTg4IDcuMTI1IC01LjE4OCA3LjEyNSAtNSA0IEMtNC4wMSAzLjM0IC0zLjAyIDIuNjggLTIgMiBDLTEuNjcgMi42NiAtMS4zNCAzLjMyIC0xIDQgQy0wLjY3IDIuNjggLTAuMzQgMS4zNiAwIDAgWiAiIGZpbGw9IiNFNzlCQTMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkyMiwxMTkpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjM3OCAzLjU2NiAzIDYuNzc2IDMgMTEgQzIuNTg3IDExLjk5IDIuMTc1IDEyLjk4IDEuNzUgMTQgQzEgMTcgMSAxNyAxLjk0MSAxOS4wMDggQzIuODM1IDIwLjM4OCAzLjc2NiAyMS43NDQgNC43MzggMjMuMDcgQzggMjguMDU5IDcuMDU4IDM0LjA4NSA2Ljk2MSAzOS44MDEgQzYuOTIzIDQzLjM4NiA3LjAyNCA0Ni41NTIgOCA1MCBDNi4wMDQgNDguNTU1IDYuMDA0IDQ4LjU1NSA0IDQ2IEMzLjU2NCA0My4wMjggMy43NjEgNDAuMTE2IDMuOTM4IDM3LjEyNSBDNC4zMyAyOS45NDcgMy43MTcgMjUuNjMyIC0wLjczOCAxOS42NzYgQy0yLjYwOSAxNS43MDkgLTEuODUyIDEyLjQyNiAtMS4xODggOC4xODggQy0xLjA3OSA3LjM5OSAtMC45NyA2LjYxMSAtMC44NTcgNS43OTkgQy0wLjU4OCAzLjg2NCAtMC4yOTYgMS45MzEgMCAwIFogIiBmaWxsPSIjQjE1RTY0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDYsNTAzKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjY2IDEuMzIgMS4zMiAyIDIgQzIuNjYgMiAzLjMyIDIgNCAyIEM0LjMzIDMuMzIgNC42NiA0LjY0IDUgNiBDLTEuOTY5IDExLjM3NSAtOC45NDIgMTYuNzQxIC0xNiAyMiBDLTE2Ljk5IDIxLjM0IC0xNy45OCAyMC42OCAtMTkgMjAgQy0xOC40NjQgMTkuNjA4IC0xNy45MjggMTkuMjE2IC0xNy4zNzUgMTguODEyIEMtMTAuMTQ1IDEzLjI5NSAtNS4xOTYgNy4zNjEgMCAwIFogIiBmaWxsPSIjRjhERERDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNDEsMTgxKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzEuMzMgMi45NyAxLjY2IDUuOTQgMiA5IEMzLjMyIDguMDEgNC42NCA3LjAyIDYgNiBDNi4xMjQgNy4xMzQgNi4yNDggOC4yNjkgNi4zNzUgOS40MzggQzYuNTgxIDEwLjYxMyA2Ljc4OCAxMS43ODkgNyAxMyBDNy42NiAxMy4zMyA4LjMyIDEzLjY2IDkgMTQgQzYuNjg4IDE2LjA2MiA2LjY4OCAxNi4wNjIgNCAxOCBDMC4zMDMgMTYuNzY4IC0wLjM3NCAxNS4xMiAtMi4xMzMgMTEuNzY2IEMtNCA3Ljk2NCAtNCA3Ljk2NCAtNCA2IEMtMi4xMjUgMi43NSAtMi4xMjUgMi43NSAwIDAgWiAiIGZpbGw9IiNEMTdEODkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ5LDI2NikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMC45OSAwLjY2IDEuOTggMSAzIEMwLjAzMSAzLjc0MyAtMC45MzkgNC40ODUgLTEuOTM4IDUuMjUgQy00LjUwMyA3LjM3MSAtNS41MzUgOC42MjkgLTYgMTIgQy02LjY2IDEyLjY2IC03LjMyIDEzLjMyIC04IDE0IEMtOS42NjcgMTQgLTExLjMzMyAxNCAtMTMgMTQgQy0xMy44NzUgMTAuODEyIC0xMy44NzUgMTAuODEyIC0xNCA3IEMtMTAuNjU4IDMuMzM5IC03LjkyMyAxLjUzMiAtMyAxIEMtMi4wMSAwLjY3IC0xLjAyIDAuMzQgMCAwIFogIiBmaWxsPSIjRjZDRkNDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3NjUsMjM3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzIuMTg1IDE2Ljc0NSAyLjE4NSAxNi43NDUgMSAyNCBDMC42NyAyNCAwLjM0IDI0IDAgMjQgQzAgMTcuMDcgMCAxMC4xNCAwIDMgQy0wLjUxNiA0Ljg3NyAtMS4wMzEgNi43NTQgLTEuNTYyIDguNjg4IEMtMy44MTggMTYuMDc2IC03LjE3OSAyMi4zMDggLTExIDI5IEMtMTEuMzE3IDI5Ljc2MiAtMTEuNjM0IDMwLjUyNCAtMTEuOTYxIDMxLjMwOSBDLTEzIDMzIC0xMyAzMyAtMTUuMTI1IDMzLjc1IEMtMTUuNzQ0IDMzLjgzMyAtMTYuMzYyIDMzLjkxNSAtMTcgMzQgQy0xNi41MDQgMzMuMjEgLTE2LjAwNyAzMi40MiAtMTUuNDk2IDMxLjYwNSBDLTEwLjczOCAyMy43MDYgLTcuMjIzIDE1Ljg3NSAtNC4yNiA3LjEzNSBDLTQuMTI1IDYuNzQ0IC00LjEyNSA2Ljc0NCAtMy40NDUgNC43NjIgQy0zLjIxMyA0LjA2IC0yLjk4MiAzLjM1OCAtMi43NDMgMi42MzUgQy0yIDEgLTIgMSAwIDAgWiAiIGZpbGw9IiNFMzhEOTciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkzNCwxNDgpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjEwMiAwLjk0OCA5LjA3MyA2LjQ3IDEyLjU5OCAxMS4wOTggQzE0Ljk5MiAxNC41NTggMTYuMDQzIDE2LjE5MSAxNS44MTIgMjAuNSBDMTUuNTQ0IDIxLjMyNSAxNS4yNzYgMjIuMTUgMTUgMjMgQzE0LjY3IDIyLjM0IDE0LjM0IDIxLjY4IDE0IDIxIEMxMy4zNCAyMSAxMi42OCAyMSAxMiAyMSBDMTEuNzUzIDIwLjQ1MyAxMS43NTMgMjAuNDUzIDEwLjUgMTcuNjg4IEM4LjA5NCAxMi44MTQgNC44OTggOC42MjkgMS42MDkgNC4zMiBDMCAyIDAgMiAwIDAgWiAiIGZpbGw9IiNFNTlDQTYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkyNiw3NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuOTI0IDEuNTQ0IDEwLjU1OSA0LjY5NSAxNS42MjUgOCBDMTcuMzA0IDkuMDg1IDE4Ljk4MyAxMC4xNjggMjAuNjY0IDExLjI1IEMyMS40MDEgMTEuNzMgMjIuMTM4IDEyLjIwOSAyMi44OTcgMTIuNzAzIEMyNSAxNCAyNSAxNCAyNy4yMDggMTQuOTg0IEMyOSAxNiAyOSAxNiAzMCAxOSBDMjYuMjgxIDE4LjQ5MyAyMy4yNjUgMTcuODg0IDIwIDE2IEMyMCAxNS4zNCAyMCAxNC42OCAyMCAxNCBDMTkuNDEgMTMuODggMTguODIgMTMuNzYgMTguMjExIDEzLjYzNiBDMTUuOTQyIDEyLjk4MyAxNC41MjggMTIuMTg0IDEyLjYxNyAxMC44MiBDMTIuMDA3IDEwLjM4NiAxMS4zOTggOS45NTEgMTAuNzcgOS41MDQgQzEwLjE0NCA5LjA0OSA5LjUxOSA4LjU5NCA4Ljg3NSA4LjEyNSBDOC4yNDIgNy42NzggNy42MDkgNy4yMyA2Ljk1NyA2Ljc3IEM0LjA1MSA0LjY3OCAyLjAwNCAzLjAwNiAwIDAgWiAiIGZpbGw9IiNFRENDQ0QiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDY3MiwyMTMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjIzMSAxLjA1MSAwLjQ2MSAyLjEwMSAwLjY5OSAzLjE4NCBDMi4zNzEgMTAuNDc3IDMuOTE5IDE2Ljk5MyA4LjE0NSAyMy4zMDEgQzguMjg2IDIzLjU4MSA4LjI4NiAyMy41ODEgOSAyNSBDOC42NyAyNS45OSA4LjM0IDI2Ljk4IDggMjggQzQuNzk4IDIyLjc1NiAxLjYzMiAxNy41NTYgLTEgMTIgQy0xLjMzIDEzLjMyIC0xLjY2IDE0LjY0IC0yIDE2IEMtNC4wMzQgMTIuMjcgLTUgMTAuMzMxIC01IDYgQy01LjY2IDUuNjcgLTYuMzIgNS4zNCAtNyA1IEMtMS4xMjUgMCAtMS4xMjUgMCAwIDAgWiAiIGZpbGw9IiNEN0I0QjUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDY0MCwxNTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjk1OCAtMC4yMjggNi42NzkgMC40NDkgMTAuMzEyIDIgQzExLjE5NiAyLjM3MSAxMi4wNzkgMi43NDMgMTIuOTg4IDMuMTI1IEMxMy42NTIgMy40MTQgMTQuMzE2IDMuNzAzIDE1IDQgQzE0LjY3IDQuOTkgMTQuMzQgNS45OCAxNCA3IEMxNC42MTkgNy4wODIgMTUuMjM4IDcuMTY1IDE1Ljg3NSA3LjI1IEMxOCA4IDE4IDggMTkuMTMzIDEwLjA0NyBDMTkuNDE5IDEwLjY5MSAxOS43MDUgMTEuMzM2IDIwIDEyIEMxOS4zOTcgMTEuNzk1IDE4Ljc5MyAxMS41OSAxOC4xNzIgMTEuMzc5IEMxNy4zNzMgMTEuMTA5IDE2LjU3MyAxMC44NCAxNS43NSAxMC41NjIgQzE0Ljk2MSAxMC4yOTYgMTQuMTcyIDEwLjAyOSAxMy4zNTkgOS43NTQgQzcuMzM5IDcuODMgNy4zMzkgNy44MyA1IDkgQzEuOTY5IDYuOTggMS4yNzggNi4yNDMgMCAzIEMwIDIuMDEgMCAxLjAyIDAgMCBaIE0xIDEgQzIgMyAyIDMgMiAzIFogIiBmaWxsPSIjRTQ5NzlGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNjUsNjIpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjg3NSAyLjUgMi44NzUgMi41IDUgNSBDNC42NyA1LjY2IDQuMzQgNi4zMiA0IDcgQzIuOTA3IDYuOTE4IDEuODE0IDYuODM1IDAuNjg4IDYuNzUgQy0zIDcgLTMgNyAtNC44NzUgOC41NjIgQy02LjMxNCAxMS42OCAtNi42NzMgMTQuNTk5IC03IDE4IEMtNy4zMyAxOCAtNy42NiAxOCAtOCAxOCBDLTggMTQuNyAtOCAxMS40IC04IDggQy04LjY2IDggLTkuMzIgOCAtMTAgOCBDLTkuNDAxIDUuNjQ4IC04LjczMSAzLjMxNCAtOCAxIEMtNS4xMTEgLTAuNDQ0IC0zLjIwNCAtMC4zNzcgMCAwIFogIiBmaWxsPSIjRjlDQ0NDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MjgsNDAwKSIvPg0KPHBhdGggZD0iTTAgMCBDMC45ODkgMi41OTIgMS4xMTUgMy43MDIgMC4xMDIgNi4zMzIgQy00LjE5NCAxMy41NDggLTkuMTYxIDE5LjcyNyAtMTcuNTYyIDIxLjkzOCBDLTE4LjM2NyAyMS45NTggLTE5LjE3MSAyMS45NzkgLTIwIDIyIEMtMTkuMzQgMjEuNjcgLTE4LjY4IDIxLjM0IC0xOCAyMSBDLTE3LjY3IDIwLjAxIC0xNy4zNCAxOS4wMiAtMTcgMTggQy0xNS40MzggMTYuMzEyIC0xNS40MzggMTYuMzEyIC0xNCAxNSBDLTE0LjY2IDE1IC0xNS4zMiAxNSAtMTYgMTUgQy0xNSAxMiAtMTUgMTIgLTExLjkzOCAxMC4zMTIgQy0xMC45NjggOS44NzkgLTkuOTk5IDkuNDQ2IC05IDkgQy04LjY3IDEwLjMyIC04LjM0IDExLjY0IC04IDEzIEMtNC40ODkgOC45ODcgLTIuMjM1IDQuNzkgMCAwIFogIiBmaWxsPSIjQzE5NTk2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NzMsMjc4KSIvPg0KPHBhdGggZD0iTTAgMCBDMS45OCAwLjY2IDMuOTYgMS4zMiA2IDIgQzYuMTAzIDIuNzg0IDYuMjA2IDMuNTY3IDYuMzEyIDQuMzc1IEM3IDcgNyA3IDEwIDkgQzExLjQxMiAxMy4yMzcgMTEuNzI5IDE4LjU4NSAxMSAyMyBDMTAuMDEgMjMuNjYgOS4wMiAyNC4zMiA4IDI1IEM2LjE5NiAyMi4yNDEgNS45ODcgMjEuMTEgNi4zNzUgMTcuNzUgQzYuNDc4IDE3LjI5NiA2LjQ3OCAxNy4yOTYgNyAxNSBDNi4wMSAxNC42NyA1LjAyIDE0LjM0IDQgMTQgQzMuODk3IDEyLjk4OSAzLjc5NCAxMS45NzkgMy42ODggMTAuOTM4IEMyLjk2MyA2Ljc4OCAxLjc3NyAzLjc4NiAwIDAgWiAiIGZpbGw9IiNFMEEzQTYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg2NSwyMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEM5LjQ0NiA4LjMzNSAxNC40NzUgMjAuNjUgMTYgMzMgQzE2LjExIDM2LjEyNyAxNi4wOTUgMzkuMjQ3IDE2LjA2MiA0Mi4zNzUgQzE2LjA1OCA0My4yMDYgMTYuMDUzIDQ0LjAzOCAxNi4wNDkgNDQuODk1IEMxNi4wMzcgNDYuOTMgMTYuMDE5IDQ4Ljk2NSAxNiA1MSBDMTUuNjcgNTEgMTUuMzQgNTEgMTUgNTEgQzE0LjkxNCA0OS44MTQgMTQuODI3IDQ4LjYyOCAxNC43MzggNDcuNDA2IEMxMy41MzggMzIuODk1IDEwLjg5MSAxOS45OTcgMy4zMzIgNy4zMzIgQzEuOTcyIDQuOTUgMC45NjEgMi41NjUgMCAwIFogIiBmaWxsPSIjRDE3Qjg2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MTUsOTApIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDMS40NDMgMS41NTkgMC44ODYgMi4xMTkgMC4zMTIgMi42OTUgQy04LjMgMTEuNzQ1IC0xNC42NTMgMjEuODY4IC0xOCAzNCBDLTE4LjY2IDM0IC0xOS4zMiAzNCAtMjAgMzQgQy0xOS42MiAyMy40OTkgLTE3LjUyMSAxOC40NTYgLTEwIDExIEMtOC4yMTggOS4wNzMgLTYuNDQ3IDcuMTM1IC00LjY4OCA1LjE4OCBDLTMuODA0IDQuMjEyIC0yLjkyMSAzLjIzNiAtMi4wMTIgMi4yMyBDLTEuMzQ4IDEuNDk0IC0wLjY4NCAwLjc1OCAwIDAgWiAiIGZpbGw9IiNCMTdDODQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc5LDg2KSIvPg0KPHBhdGggZD0iTTAgMCBDNS43NDIgMi4wNTEgOS4xMTIgNi41NDggMTIuNjI1IDExLjMxMiBDMjIuMDA0IDIzLjg1NyAyMi4wMDQgMjMuODU3IDI2LjQzOCAyNi44MTIgQzI3LjQ4OSAyNy41MTQgMjguNTQxIDI4LjIxNSAyOS42MjUgMjguOTM4IEMyOS4yOTUgMjkuMTAzIDI5LjI5NSAyOS4xMDMgMjcuNjI1IDI5LjkzOCBDMjAuMTQ4IDI1LjE3NSAxNS4wOTIgMTguNzg2IDkuNjI1IDExLjkzOCBDNy45NjYgOS45MzEgNi4yOTUgNy45MzUgNC42MjUgNS45MzggQzQuMTA5IDUuMjk4IDMuNTk0IDQuNjU5IDMuMDYyIDQgQzIuNTg4IDMuNjQ5IDIuMTE0IDMuMjk5IDEuNjI1IDIuOTM4IEMwLjMwNSAzLjI2NyAtMS4wMTUgMy41OTggLTIuMzc1IDMuOTM4IEMtMy4wMzUgNi41NzcgLTMuNjk1IDkuMjE3IC00LjM3NSAxMS45MzggQy00LjcwNSAxMS45MzggLTUuMDM1IDExLjkzOCAtNS4zNzUgMTEuOTM4IEMtNS40NTYgMTAuNTAxIC01LjUxNCA5LjA2MyAtNS41NjIgNy42MjUgQy01LjU5NyA2LjgyNCAtNS42MzIgNi4wMjQgLTUuNjY4IDUuMTk5IEMtNS4zNzUgMi45MzggLTUuMzc1IDIuOTM4IC00LjAxMiAxLjE0MSBDLTIuMzc1IC0wLjA2MiAtMi4zNzUgLTAuMDYyIDAgMCBaICIgZmlsbD0iI0EyNTM1QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDI3LjM3NSw0MDYuMDYyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMyLjY0NSA1LjU2OSAxLjA1MyA5LjA5IC0xLjk0MSAxMy43ODkgQy0zLjE3NyAxNi4zNyAtMy4wMzMgMTguMTc2IC0zIDIxIEMtMy42NiAyMS42NiAtNC4zMiAyMi4zMiAtNSAyMyBDLTUuOTkgMjMgLTYuOTggMjMgLTggMjMgQy04LjYyNSAyMC42ODggLTguNjI1IDIwLjY4OCAtOSAxOCBDLTguNjcgMTcuNTA1IC04LjY3IDE3LjUwNSAtNyAxNSBDLTYuMTQ2IDEzLjM4NiAtNS4zMTUgMTEuNzU5IC00LjUgMTAuMTI1IEMtNC4wNzcgOS4yODIgLTMuNjU0IDguNDM5IC0zLjIxOSA3LjU3IEMtMi4wMzggNS4wOCAtMC45OTQgMi41NjkgMCAwIFogIiBmaWxsPSIjRTU5RUE2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0OSwyNTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAuNjYgMS45OCAxLjMyIDMgMiBDMS4xMjUgNy43NSAxLjEyNSA3Ljc1IDAgMTAgQy0wLjk5IDEwIC0xLjk4IDEwIC0zIDEwIEMtMy4yNjIgMTAuNTc3IC0zLjUyMyAxMS4xNTUgLTMuNzkzIDExLjc1IEMtNi43NDIgMTcuMjQ3IC0xMS43NjIgMjIuNjUzIC0xNyAyNiBDLTE3Ljk5IDI1LjY3IC0xOC45OCAyNS4zNCAtMjAgMjUgQy0xOS4zODEgMjQuNzUyIC0xOC43NjMgMjQuNTA1IC0xOC4xMjUgMjQuMjUgQy0xNS42NDkgMjIuNzk0IC0xNS4wNDkgMjEuNjIyIC0xNCAxOSBDLTEzLjM0IDE5IC0xMi42OCAxOSAtMTIgMTkgQy0xMiAxOC4zNCAtMTIgMTcuNjggLTEyIDE3IEMtMTEuNjE4IDE2LjYyOSAtMTEuNjE4IDE2LjYyOSAtOS42ODggMTQuNzUgQy02LjkyNiAxMS45MjUgLTUuNjY1IDkuNTQ3IC00IDYgQy0yLjcyNCAzLjk1NSAtMS4zNyAxLjk4NCAwIDAgWiAiIGZpbGw9IiNFRjlGQTgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkyNiwxNzEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMi4wNCAyLjk4OCAzLjAyOCA1Ljk5IDQgOSBDNC4zMDkgOS45MzYgNC42MTkgMTAuODcyIDQuOTM4IDExLjgzNiBDNy42ODEgMjAuNzc4IDcuNjgxIDIwLjc3OCA1IDI2IEMtMi45MDQgMTAuNjAyIC0yLjkwNCAxMC42MDIgLTEuMzEyIDMuNjg4IEMtMC44NzkgMi40NzEgLTAuNDQ2IDEuMjU0IDAgMCBaICIgZmlsbD0iI0JENjY2RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDc0LDI3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjA0OSAwLjY2NiAxLjA5OCAxLjMzMyAxLjE0OCAyLjAyIEMxLjY5NyA4Ljc3OCAyLjY3NiAxNS4zNTIgNCAyMiBDLTIuNDc4IDE4LjMyMyAtMi40NzggMTguMzIzIC00IDE2IEMtNC43NjYgOS41NDMgLTMuMjg4IDUuNTE5IDAgMCBaICIgZmlsbD0iI0Y2QkFCQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTE4LDYwOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC45OSAxLjk4IDEuOTggMyAzIEMzLjY2IDIuNjcgNC4zMiAyLjM0IDUgMiBDNS4wMjYgMi41OTcgNS4wNTIgMy4xOTQgNS4wNzggMy44MDkgQzUuNTM5IDEwLjg1NSA2LjkyNiAxNy40NCA4LjcxNiAyNC4yNDggQzEwLjEwMyAyOS42OTIgMTAuMTAzIDI5LjY5MiA5IDMzIEM2LjE3OCAyNi43MjUgNC4xMTIgMjAuMjk4IDIuMjUgMTMuNjg4IEMyLjAyNyAxMi45MTEgMS44MDUgMTIuMTM1IDEuNTc1IDExLjMzNCBDMC41MTEgNy40NjcgLTAuMjkxIDQuMDUzIDAgMCBaICIgZmlsbD0iI0FDNTk2MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDM5LDIwNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjUxNSA5LjA3NyAtMi4zNjkgMTcuNDUxIC01LjA2MiAyNi4wNjIgQy01LjU0IDI3LjYxMSAtNi4wMTggMjkuMTYgLTYuNDk0IDMwLjcwOSBDLTcuNjU0IDM0LjQ3NSAtOC44MjQgMzguMjM4IC0xMCA0MiBDLTEwLjY2IDQyIC0xMS4zMiA0MiAtMTIgNDIgQy0xMS4zODkgMzYuODc4IC0xMC4yNzcgMzIuMDk5IC04Ljc1IDI3LjE2OCBDLTguNTMyIDI2LjQ1IC04LjMxNCAyNS43MzIgLTguMDg5IDI0Ljk5MyBDLTcuNjMxIDIzLjQ4OSAtNy4xNyAyMS45ODUgLTYuNzA3IDIwLjQ4MyBDLTUuOTk3IDE4LjE3OCAtNS4yOTUgMTUuODcyIC00LjU5NCAxMy41NjQgQy00LjE0NiAxMi4wOTkgLTMuNjk4IDEwLjYzMyAtMy4yNSA5LjE2OCBDLTMuMDQgOC40NzggLTIuODI5IDcuNzg5IC0yLjYxMiA3LjA3OCBDLTEuMTE3IDIuMjM0IC0xLjExNyAyLjIzNCAwIDAgWiAiIGZpbGw9IiNBMjc1NzkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU2NSw0NDMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMi4zNjkgOS4zMjYgMy4xOTQgMTguNTA0IDMuMTg4IDI3LjkzOCBDMy4xODggMjguNzg4IDMuMTg5IDI5LjYzOCAzLjE4OSAzMC41MTQgQzMuMTM5IDM2LjM4OSAyLjY3NSA0Mi4xNjYgMiA0OCBDMCA0NiAwIDQ2IC0wLjI0MSA0NC4wMTMgQy0wLjIzNiA0My4yIC0wLjIzMiA0Mi4zODggLTAuMjI3IDQxLjU1IEMtMC4yMjcgNDAuNjI5IC0wLjIyNyAzOS43MDkgLTAuMjI3IDM4Ljc2IEMtMC4yMTYgMzcuNzY0IC0wLjIwNiAzNi43NjggLTAuMTk1IDM1Ljc0MiBDLTAuMTkyIDM0LjcyNCAtMC4xOSAzMy43MDYgLTAuMTg3IDMyLjY1NyBDLTAuMTc2IDI5LjM5NiAtMC4xNSAyNi4xMzYgLTAuMTI1IDIyLjg3NSBDLTAuMTE1IDIwLjY2OCAtMC4xMDYgMTguNDYxIC0wLjA5OCAxNi4yNTQgQy0wLjA3NiAxMC44MzYgLTAuMDQyIDUuNDE4IDAgMCBaICIgZmlsbD0iI0E3NzM3OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDQzLDU5MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuNjcyIDAuNDEzIDkuODQ0IDEuNTk0IDE0LjkyMiA0LjE2IEMxNyA1IDE3IDUgMjEgNSBDMjEuMzMgNC4zNCAyMS42NiAzLjY4IDIyIDMgQzIzLjMyIDQuMzIgMjQuNjQgNS42NCAyNiA3IEMyNS42NyA3LjMzIDI1LjM0IDcuNjYgMjUgOCBDMjYuOTggOC45OSAyOC45NiA5Ljk4IDMxIDExIEMzMC42NyAxMS42NiAzMC4zNCAxMi4zMiAzMCAxMyBDMjcuNjkgMTIuMzQgMjUuMzggMTEuNjggMjMgMTEgQzIzIDEwLjM0IDIzIDkuNjggMjMgOSBDMjIuMTgxIDguODk2IDIxLjM2MyA4Ljc5MSAyMC41MiA4LjY4NCBDMTYuMzc2IDcuODc5IDEyLjYyNSA2LjU1NiA4LjY4OCA1LjA2MiBDNy45NiA0Ljc5OCA3LjIzMiA0LjUzMyA2LjQ4MiA0LjI2IEMxLjEyNCAyLjI0NyAxLjEyNCAyLjI0NyAwIDAgWiAiIGZpbGw9IiNGNEQ5RDgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYzNSwyMDkpIi8+DQo8cGF0aCBkPSJNMCAwIEM1LjI5NSAwLjg1NCA5LjA1NSAxLjg1IDEzLjUgNC44NzUgQzE4LjcwOCA4LjI0MSAyMy45MzEgOS40MzQgMjkuOTM2IDEwLjYxOSBDMzQuMzc1IDExLjUxMSAzNy45OTggMTIuNzY2IDQyIDE1IEM0MS4zNCAxNS42NiA0MC42OCAxNi4zMiA0MCAxNyBDMzkuMzIyIDE2LjczNCAzOC42NDQgMTYuNDY5IDM3Ljk0NSAxNi4xOTUgQzMzLjMyMSAxNC40NDEgMjguOTY3IDEyLjg5NyAyNC4wNjIgMTIuMTg4IEMxOC41ODggMTEuMjM5IDE0LjUxOSA4LjUyMSA5Ljg1MiA1LjYyMSBDNi4yMzIgMy41NjMgMy4wNzkgMi43MDYgLTEgMiBDLTAuNjcgMS4zNCAtMC4zNCAwLjY4IDAgMCBaICIgZmlsbD0iI0I2ODg4OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTU0LDIwMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjg0MSAzLjcwNSAyLjE3IDcuMjEzIDIuMjgxIDExLjAwOCBDMi4zMTkgMTIuMTYgMi4zNTYgMTMuMzEzIDIuMzk1IDE0LjUgQzIuNDEyIDE1LjA5OCAyLjQxMiAxNS4wOTggMi41IDE4LjEyNSBDMi43NDcgMjYuNDUzIDMuMTMxIDM0LjcxMiA0IDQzIEMzLjM0IDQyLjY3IDIuNjggNDIuMzQgMiA0MiBDLTIuMTMyIDI5LjU1MSAtMS45MTQgMTIuODQgMCAwIFogIiBmaWxsPSIjQjI3RTg3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxOSwxMzEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4wNDkgMS4yNDQgMS4wOTggMi40ODggMS4xNDggMy43NyBDMS41MDMgMTEuOTExIDEuOTA4IDE5LjgyNCAzLjU5IDI3LjgyIEM0LjEwNyAzMC41NjkgNC4xNTEgMzMuMjEyIDQgMzYgQzMuMzQgMzUuMDEgMi42OCAzNC4wMiAyIDMzIEMxLjQ4NCAzMi4yNzggMC45NjkgMzEuNTU2IDAuNDM4IDMwLjgxMiBDLTIuNzUxIDI0LjU3NCAtMi4wNzQgMTcuNDMzIC0xLjYyNSAxMC42MjUgQy0xLjU4MSA5LjgxOSAtMS41MzcgOS4wMTQgLTEuNDkyIDguMTg0IEMtMS4xMzYgMi4yNzEgLTEuMTM2IDIuMjcxIDAgMCBaICIgZmlsbD0iI0FDNzc3RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTYwLDM0OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0xLjM3OCAyLjc1NiAtMy4yOTIgMi45NzggLTYuMDM1IDQuMDc4IEMtOC4wOTYgNS4wNDUgLTkuNzUgNi4xOSAtMTEuNTYyIDcuNTYyIEMtMTcuNDAyIDExLjg0NiAtMjMuMDExIDEyLjI5MSAtMzAuMDk4IDEyLjY1NiBDLTMzLjA1OCAxMy4wMDcgLTM1LjI2NiAxMy44NTcgLTM4IDE1IEMtNDEuMzEyIDE1LjEyNSAtNDEuMzEyIDE1LjEyNSAtNDQgMTUgQy0zOC4yNDIgMTEuMTYxIC0zMy4zMjcgOS44OTUgLTI2LjUgOS41NjIgQy0xOS4wOTQgOS4xMjYgLTE0LjM0IDcuMTk1IC04Ljg3NSAyLjI1IEMtNS41NzUgLTAuMzMzIC00LjA4MiAtMC40ODYgMCAwIFogIiBmaWxsPSIjQUU4Njg2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyMDYsMjk0KSIvPg0KPHBhdGggZD0iTTAgMCBDLTAuNjI1IDEuODc1IC0wLjYyNSAxLjg3NSAtMiA0IEMtNS4xMjUgNS4yNSAtNS4xMjUgNS4yNSAtOCA2IEMtOCA2LjY2IC04IDcuMzIgLTggOCBDLTkuNjUgOC42NiAtMTEuMyA5LjMyIC0xMyAxMCBDLTE2IDUuMjUgLTE2IDUuMjUgLTE2IDMgQy0xNC4yNzcgMi4yOTcgLTEyLjU0NiAxLjYxMyAtMTAuODEyIDAuOTM4IEMtOS44NSAwLjU1NSAtOC44ODcgMC4xNzIgLTcuODk1IC0wLjIyMyBDLTQuNzkxIC0xLjA1NiAtMy4wNTEgLTAuODg3IDAgMCBaICIgZmlsbD0iI0QyOTE5MiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTA2LDIxMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC4zMyAxLjk4IDAuNjYgMyAxIEMyLjY3IDEuMzMgMi4zNCAxLjY2IDIgMiBDMi44MjUgMi4xNjUgMi44MjUgMi4xNjUgNyAzIEM3IDMuMzMgNyAzLjY2IDcgNCBDNS43NyA0LjI1NCA0LjU0IDQuNTA4IDMuMjczIDQuNzcgQzEuNjQxIDUuMTE3IDAuMDA4IDUuNDY0IC0xLjYyNSA1LjgxMiBDLTIuNDMzIDUuOTc4IC0zLjI0MSA2LjE0NCAtNC4wNzQgNi4zMTQgQy0xMC4wNzkgNy42MDggLTE0Ljg1NCA5LjU2OSAtMjAgMTMgQy0yMy44MzkgMTQuODcgLTI0LjY1IDE1LjA4NyAtMjkgMTQgQy0yNi4zNiAxMy4wMSAtMjMuNzIgMTIuMDIgLTIxIDExIEMtMjEuMzMgMTAuMzQgLTIxLjY2IDkuNjggLTIyIDkgQy0yMC45NDggOC42MDggLTE5Ljg5NiA4LjIxNiAtMTguODEyIDcuODEyIEMtMTcuMjA4IDcuMjA5IC0xNS42MDQgNi42MDUgLTE0IDYgQy0xMi44ODEgNS41NzggLTExLjc2MiA1LjE1NyAtMTAuNjA5IDQuNzIzIEMtOS40MzkgNC4yNzggLTguMjY4IDMuODMzIC03LjA2MiAzLjM3NSBDLTUuOTQgMi45NSAtNC44MTcgMi41MjQgLTMuNjYgMi4wODYgQy0xIDEgLTEgMSAwIDAgWiAiIGZpbGw9IiNCRTZDNzQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM1MywxMTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuMTY1IDAuMzMgMC4xNjUgMiAxIEMzLjA0NyA2LjE0OCAzLjE1MyAxMS4yMSAzLjEyNSAxNi40MzggQzMuMTI5IDE3LjE1IDMuMTMzIDE3Ljg2MiAzLjEzNyAxOC41OTYgQzMuMTI4IDIzLjQ3NiAyLjg0MiAyOC4xODcgMiAzMyBDMS42NyAzMy4xNjUgMS42NyAzMy4xNjUgMCAzNCBDMCAyMi43OCAwIDExLjU2IDAgMCBaICIgZmlsbD0iI0FFODA4MyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTY4LDM5OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC45OSAxLjk4IDEuOTggMyAzIEMzLjk5IDIuMzQgNC45OCAxLjY4IDYgMSBDNy42MjUgMy42ODggNy42MjUgMy42ODggOSA3IEM4LjE4OCA5Ljg3NSA4LjE4OCA5Ljg3NSA3IDEyIEM0Ljc1IDExLjg3NSA0Ljc1IDExLjg3NSAyIDExIEMtMC41MTkgNy44NTIgLTIuMzgxIDUuMDI0IC0zIDEgQy0yLjAxIDAuNjcgLTEuMDIgMC4zNCAwIDAgWiAiIGZpbGw9IiNDMTc4ODYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYyLDI3MykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMzIgMS42NSAyLjY0IDMuMyA0IDUgQzQuOTkgNS42NiA1Ljk4IDYuMzIgNyA3IEM3LjMzIDUuMDIgNy42NiAzLjA0IDggMSBDOC45OSAxIDkuOTggMSAxMSAxIEMxMC42NyA0Ljk2IDEwLjM0IDguOTIgMTAgMTMgQzkuMzQgMTMgOC42OCAxMyA4IDEzIEM4IDExLjY4IDggMTAuMzYgOCA5IEM2LjY4IDkgNS4zNiA5IDQgOSBDMy4wMSAxMC45OCAyLjAyIDEyLjk2IDEgMTUgQy0wLjY1IDE0LjY3IC0yLjMgMTQuMzQgLTQgMTQgQy0zLjY3IDEzLjAxIC0zLjM0IDEyLjAyIC0zIDExIEMtMi42NyAxMS45OSAtMi4zNCAxMi45OCAtMiAxNCBDLTEuMzQgMTQgLTAuNjggMTQgMCAxNCBDMCA5LjM4IDAgNC43NiAwIDAgWiAiIGZpbGw9IiNBOTU0NjUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDY0LDI1MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMTE1IDMuMzQ0IDAuODcxIDQuMzQ4IDAuMDA0IDcuNjY4IEMtMC4yMjUgOC41NjEgLTAuNDU0IDkuNDUzIC0wLjY4OSAxMC4zNzMgQy0wLjkzNiAxMS4zMDIgLTEuMTgzIDEyLjIzMSAtMS40MzggMTMuMTg4IEMtMS42OCAxNC4xMjggLTEuOTIzIDE1LjA2OCAtMi4xNzQgMTYuMDM3IEMtMi43NzUgMTguMzYgLTMuMzg0IDIwLjY4MSAtNCAyMyBDLTQuOTkgMjMgLTUuOTggMjMgLTcgMjMgQy03LjY2IDIzLjMzIC04LjMyIDIzLjY2IC05IDI0IEMtNy45MDUgMTguNjE3IC02LjU5MyAxMy4zNCAtNS4wNjIgOC4wNjIgQy00Ljc0NCA2Ljk2IC00LjQyNiA1Ljg1OCAtNC4wOTggNC43MjMgQy0zIDIgLTMgMiAwIDAgWiAiIGZpbGw9IiNFRkE5QUQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU5NSwxODIpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjEyNSAzLjgzMSAyLjA5NyA1LjY5OCAxIDEwIEMtMC42NTEgMTQuNjM5IC0xLjg1NSAxNy4zMjYgLTYgMjAgQy02LjY2IDIwLjk5IC03LjMyIDIxLjk4IC04IDIzIEMtNy41MTkgMTYuOTM0IC02LjE1NiAxMi40MTYgLTMuNDM4IDcgQy0zLjEwOCA2LjMyMSAtMi43NzkgNS42NDEgLTIuNDM5IDQuOTQxIEMtMS42MzcgMy4yODkgLTAuODIgMS42NDQgMCAwIFogIiBmaWxsPSIjRjJBOUFGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMyw5NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzYuNjI3IDAuNjIyIDEzLjI0IDAuOTIxIDE5Ljg5MSAxLjE2IEMyMS4wMjkgMS4yMDMgMjIuMTY3IDEuMjQ3IDIzLjM0IDEuMjkxIEMyNi4xMDcgMS4zOTYgMjguODc0IDEuNDk4IDMxLjY0MSAxLjU5OCBDMzEuODA2IDEuOTI4IDMxLjgwNiAxLjkyOCAzMi42NDEgMy41OTggQzI4LjQxMiAzLjY1NyAyNC4xODMgMy42OTIgMTkuOTUzIDMuNzIzIEMxOS4zNjQgMy43MzEgMTkuMzY0IDMuNzMxIDE2LjM4MSAzLjc3MyBDOC4yODEgMy44MTggMC42MDUgMy4wNzEgLTcuMzU5IDEuNTk4IEMtNy42ODkgMi41ODggLTguMDE5IDMuNTc4IC04LjM1OSA0LjU5OCBDLTguMzU5IDMuMjc4IC04LjM1OSAxLjk1OCAtOC4zNTkgMC41OTggQy01LjEwNiAtMC40ODcgLTMuMzc1IC0wLjM0OSAwIDAgWiAiIGZpbGw9IiNEMTc1N0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ3MC4zNTkzNzUsNDkwLjQwMjM0Mzc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMjAuMzE3IC0wLjQ1NCAyMC4zMTcgLTAuNDU0IDI2IDIgQzI4LjM4NyA0LjU2MiAyOSA1LjQzMyAyOSA5IEMyMS40OTIgOS4zNjkgMjEuNDkyIDkuMzY5IDE5IDcuNSBDMTguNjcgNy4wMDUgMTguMzQgNi41MSAxOCA2IEMxOS4xNTUgNS44MzUgMTkuMTU1IDUuODM1IDI1IDUgQzE2LjcyMiAzLjE2OSA4LjQwNiAyLjA1MyAwIDEgQzAgMC42NyAwIDAuMzQgMCAwIFogIiBmaWxsPSIjQkU3QTg0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMTAsMTg5KSIvPg0KPHBhdGggZD0iTTAgMCBDMi4wNjMgLTAuMDAyIDQuMTI1IC0wLjAyIDYuMTg4IC0wLjAzOSBDNy40OTkgLTAuMDQxIDguODExIC0wLjA0MyAxMC4xNjIgLTAuMDQ1IEMxMC43NTkgLTAuMDQ3IDEwLjc1OSAtMC4wNDcgMTMuNzc5IC0wLjA1OCBDMTcuMjA4IDAuMTkxIDE5LjkzOCAwLjk1NiAyMy4xMzUgMi4xODUgQzIzLjEzNSAyLjUxNSAyMy4xMzUgMi44NDUgMjMuMTM1IDMuMTg1IEMxMy44NTEgMy4yNTYgNC41OTkgMy4wNDYgLTQuNjc3IDIuNjg1IEMtNS45NTQgMi42MzggLTcuMjMxIDIuNTkgLTguNTQ3IDIuNTQxIEMtMTEuNjUzIDIuNDI0IC0xNC43NTkgMi4zMDYgLTE3Ljg2NSAyLjE4NSBDLTE3Ljg2NSAxLjg1NSAtMTcuODY1IDEuNTI1IC0xNy44NjUgMS4xODUgQy0xMS45NSAtMC4yMTIgLTYuMDQ3IC0wLjAwMSAwIDAgWiAiIGZpbGw9IiNCMzVENjkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDEzNC44NjQ5OTAyMzQzNzUsNTAuODE0Njk3MjY1NjI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQy0xOS45NjQgMjQuMTM0IC0xOS45NjQgMjQuMTM0IC0zMyAyNiBDLTM1LjI1IDI1LjU1OSAtMzUuMjUgMjUuNTU5IC0zNyAyNSBDLTM2LjI2MSAyNC43MiAtMzUuNTIzIDI0LjQ0MSAtMzQuNzYyIDI0LjE1MiBDLTIwLjc3NiAxOC42MjUgLTEwLjUwNyAxMC41MDcgMCAwIFogIiBmaWxsPSIjQUE3Mjc4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNDksOTMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDMC42NCA1LjYyOCAtMS4yMTIgNy4xOTUgLTUuMzEyIDkuNjI1IEMtNi4yNTcgMTAuMTk1IC03LjIwMiAxMC43NjUgLTguMTc2IDExLjM1MiBDLTkuMTA4IDExLjg5NiAtMTAuMDQgMTIuNDQgLTExIDEzIEMtMTIuNjY3IDEzLjk5OSAtMTQuMzM0IDE0Ljk5OSAtMTYgMTYgQy0xNC4xNDEgOS4xODQgLTEwLjgyMiA2LjI2NSAtNC44NzUgMi42ODggQy00LjAwNiAyLjE1NSAtMy4xMzcgMS42MjMgLTIuMjQyIDEuMDc0IEMtMS41MDIgMC43MiAtMC43NjIgMC4zNjUgMCAwIFogIiBmaWxsPSIjRjlCRUMxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MTQsNDQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuOTkgMC42NiAxLjk4IDEgMyBDMS4zMyAyLjAxIDEuNjYgMS4wMiAyIDAgQzIgMi45NyAyIDUuOTQgMiA5IEMxLjE3NSA4LjgzNSAxLjE3NSA4LjgzNSAtMyA4IEMtMS42OCA3LjY3IC0wLjM2IDcuMzQgMSA3IEMwLjY3IDYuNjcgMC4zNCA2LjM0IDAgNiBDLTIuMDI0IDYuMDkgLTQuMDQ1IDYuMjQ2IC02LjA2MiA2LjQzOCBDLTcuMTY3IDYuNTM5IC04LjI3MiA2LjY0MSAtOS40MSA2Ljc0NiBDLTkuODM3IDYuNzg4IC05LjgzNyA2Ljc4OCAtMTIgNyBDLTExLjM0IDYuMDEgLTEwLjY4IDUuMDIgLTEwIDQgQy0xMC45NDkgNC41MTYgLTExLjg5NyA1LjAzMSAtMTIuODc1IDUuNTYyIEMtMTMuOTA2IDYuMDM3IC0xNC45MzggNi41MTEgLTE2IDcgQy0xNi42NiA2LjY3IC0xNy4zMiA2LjM0IC0xOCA2IEMtMTYuMTMzIDQuOTg1IC0xNC4yNTYgMy45ODkgLTEyLjM3NSAzIEMtMTEuMzMxIDIuNDQzIC0xMC4yODcgMS44ODYgLTkuMjExIDEuMzEyIEMtNS44NTkgLTAuMDU4IC0zLjU4IC0wLjI1OCAwIDAgWiAiIGZpbGw9IiNFNkM1QzUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM0NywyMDEpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjAwMiAwLjUwNCAxMC43MjYgMS44MTkgMTYuMTg4IDQuMzEyIEMxNi44NzMgNC42MDggMTcuNTU4IDQuOTA0IDE4LjI2NCA1LjIwOSBDMjIuMzI2IDcuMDE5IDI1LjYyOSA5LjAzNSAyOSAxMiBDMjguNjcgMTIuNjYgMjguMzQgMTMuMzIgMjggMTQgQzI0Ljg1NCAxMy42NCAyMy4yMTUgMTMuMTc1IDIwLjczIDExLjE0OCBDMTcuNzc3IDguODI0IDE0LjkyNyA3LjQwNCAxMS41IDUuODc1IEMxMC4zOTcgNS4zNzcgOS4yOTMgNC44OCA4LjE1NiA0LjM2NyBDNS40NTQgMy4xOTcgMi43NDIgMi4wNzQgMCAxIEMwIDAuNjcgMCAwLjM0IDAgMCBaICIgZmlsbD0iI0VDOURBNyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODcwLDY1KSIvPg0KPHBhdGggZD0iTTAgMCBDOC43ODggMi44NDMgMTQuNTQgMTAuMTkzIDE5IDE4IEMxOC42NyAxOC45OSAxOC4zNCAxOS45OCAxOCAyMSBDMTcuNjYyIDIwLjQ5NSAxNy4zMjUgMTkuOTg5IDE2Ljk3NyAxOS40NjkgQzE2LjUzMSAxOC44MTkgMTYuMDg1IDE4LjE2OSAxNS42MjUgMTcuNSBDMTUuMTg0IDE2Ljg1IDE0Ljc0MyAxNi4yMDEgMTQuMjg5IDE1LjUzMSBDMTMuODY0IDE1LjAyNiAxMy40MzggMTQuNTIxIDEzIDE0IEMxMi4zNCAxNCAxMS42OCAxNCAxMSAxNCBDMTEgMTMuMzQgMTEgMTIuNjggMTEgMTIgQzEwLjM0IDEyIDkuNjggMTIgOSAxMiBDOC42NyAxMi42NiA4LjM0IDEzLjMyIDggMTQgQzYuNzQzIDExLjA5NCA2IDkuMjA0IDYgNiBDNS4zNCA2IDQuNjggNiA0IDYgQzIuNjExIDQuMDM5IDEuMjc0IDIuMDM4IDAgMCBaICIgZmlsbD0iI0U5OTRBMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTYsMTk3KSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjk5IDAgMS45OCAwIDMgQy0yLjM1MiA0LjE3NiAtMy43NzUgNC4xMjkgLTYuMzk1IDQuMTMzIEMtNi44MzEgNC4xMzMgLTYuODMxIDQuMTMzIC05LjA0MSA0LjEzNyBDLTkuOTU2IDQuMTMzIC0xMC44NyA0LjEyOSAtMTEuODEyIDQuMTI1IEMtMTIuMjY0IDQuMTI3IC0xMi4yNjQgNC4xMjcgLTE0LjU0OSA0LjEzNyBDLTE4LjgyIDQuMTMgLTIyLjgzOSA0LjA5OSAtMjcgMyBDLTI0LjY0MyAwLjY0MyAtMjQuMDY4IDAuNzIxIC0yMC44NTkgMC41ODYgQy0yMC4wMzYgMC41NDcgLTE5LjIxMiAwLjUwOSAtMTguMzYzIDAuNDY5IEMtMTcuOTMyIDAuNDUzIC0xNy45MzIgMC40NTMgLTE1Ljc1IDAuMzc1IEMtMTQuOTAzIDAuMzM2IC0xNC4wNTYgMC4yOTggLTEzLjE4NCAwLjI1OCBDLTguNzg2IDAuMDY2IC00LjQwMiAtMC4wNDMgMCAwIFogIiBmaWxsPSIjRkJDMkM1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMTUsMTI2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC40NyAwLjAwOSAwLjQ3IDAuMDA5IDIuODQ4IDAuMDU1IEMzLjUzNyAwLjA3OCA0LjIyNyAwLjEwMSA0LjkzOCAwLjEyNSBDNC45MzggMC40NTUgNC45MzggMC43ODUgNC45MzggMS4xMjUgQzQuNTQgMS4yMDggNC41NCAxLjIwOCAyLjUyNiAxLjYyOCBDLTEuMTMgMi4zOTMgLTQuNzg0IDMuMTY1IC04LjQzOCAzLjkzOCBDLTkuMDYzIDQuMDY4IC05LjA2MyA0LjA2OCAtMTIuMjMgNC43MjkgQy0xOS4yODcgNi4yMjUgLTI2LjIwMSA3Ljg5NCAtMzMuMDYyIDEwLjEyNSBDLTMzLjcyMyA5LjQ2NSAtMzQuMzgyIDguODA1IC0zNS4wNjIgOC4xMjUgQy0zMS45MTggNy4xNjEgLTI4Ljc3MiA2LjIwNSAtMjUuNjI1IDUuMjUgQy0yNC43NDcgNC45ODEgLTIzLjg2OCA0LjcxMSAtMjIuOTYzIDQuNDM0IEMtNy42NjkgLTAuMTk0IC03LjY2OSAtMC4xOTQgMCAwIFogIiBmaWxsPSIjQjk4Mzg5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NjIuMDYyNSwxOS44NzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjMgMC4zMyA2LjYgMC42NiAxMCAxIEM5LjgxNCAxLjc4NCA5LjYyOSAyLjU2NyA5LjQzOCAzLjM3NSBDOSA2IDkgNiAxMCA4IEM5LjY3IDguNjYgOS4zNCA5LjMyIDkgMTAgQzkuNjYgMTAuMzMgMTAuMzIgMTAuNjYgMTEgMTEgQzYuMTkyIDEwLjU1MyAzLjMxMSA5LjYwMyAwIDYgQy0wLjMxMiAyLjc1IC0wLjMxMiAyLjc1IDAgMCBaICIgZmlsbD0iI0UzQThBOSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODQ2LDIwOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuMDM4IDIuMDM4IDMuMDM4IDMuNzc5IDQuMzc1IDYuMzEyIEM2LjI5NiA5Ljg0NyA4LjM0NyAxMi45NTQgMTEgMTYgQzEwLjY3IDE2LjY2IDEwLjM0IDE3LjMyIDEwIDE4IEM4LjY4IDE3LjAxIDcuMzYgMTYuMDIgNiAxNSBDNy42NSAxNi42NSA5LjMgMTguMyAxMSAyMCBDMTAuNjcgMjAuNjYgMTAuMzQgMjEuMzIgMTAgMjIgQzAuNjIzIDExLjk3NyAwLjYyMyAxMS45NzcgLTEgNyBDLTAuNjg4IDMuMTI1IC0wLjY4OCAzLjEyNSAwIDAgWiAiIGZpbGw9IiNFMkJFQkUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYzMCwxNjIpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuNjYgMCAxLjMyIDAgMiBDLTAuOTkgMi4zMyAtMS45OCAyLjY2IC0zIDMgQy0zLjMzIDMuNjYgLTMuNjYgNC4zMiAtNCA1IEMtOC4xOTUgNi4zOTggLTEyLjkwMiA3LjA0MyAtMTYuOTU3IDUuMDI3IEMtMTcuNjMxIDQuNjg4IC0xOC4zMDUgNC4zNDkgLTE5IDQgQy0yMS4zNTkgMy41ODYgLTIxLjM1OSAzLjU4NiAtMjMuNzUgMy4zNzUgQy0yNC41NDkgMy4zIC0yNS4zNDggMy4yMjUgLTI2LjE3MiAzLjE0OCBDLTI2Ljc3NSAzLjA5OSAtMjcuMzc4IDMuMDUgLTI4IDMgQy0yOCAyLjY3IC0yOCAyLjM0IC0yOCAyIEMtMjYuNzQ3IDEuOTM5IC0yNS40OTQgMS44NzkgLTI0LjIwMyAxLjgxNiBDLTIyLjU1MiAxLjczMiAtMjAuOTAxIDEuNjQ3IC0xOS4yNSAxLjU2MiBDLTE4LjQyNSAxLjUyMyAtMTcuNiAxLjQ4NCAtMTYuNzUgMS40NDMgQy0xNS45NTEgMS40MDEgLTE1LjE1MiAxLjM2IC0xNC4zMjggMS4zMTYgQy0xMy41OTUgMS4yOCAtMTIuODYyIDEuMjQzIC0xMi4xMDYgMS4yMDUgQy03LjkyNiAwLjc5OCAtNC4yODggLTAuMDk3IDAgMCBaICIgZmlsbD0iI0VEQTVBQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjk1LDEzOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuNTE5IDAuMjkgOS4yIDIuNzMgMTMuNzMgNS42MjUgQzE4LjQ0MiA4LjQ4IDIzLjMwNSA4LjMxMiAyOC42MzkgOC41MTggQzMzLjc4NSA4Ljc4NSAzMy43ODUgOC43ODUgMzYgMTEgQzIzLjQzOCAxMS45NTggMTUuODgzIDEwLjM2MyA1IDQgQzMuMzQ4IDMuMjk5IDEuNjg1IDIuNjE4IDAgMiBDMCAxLjM0IDAgMC42OCAwIDAgWiAiIGZpbGw9IiNCMDhDOEQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc3MiwyOTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuOTkgMC42NiAxLjk4IDEgMyBDLTguMTk1IDkuNTIxIC0xNi4yOTMgMTQuNzIxIC0yOCAxMyBDLTI4LjY2IDEyLjM0IC0yOS4zMiAxMS42OCAtMzAgMTEgQy0yOC45OTggMTAuOTc0IC0yNy45OTcgMTAuOTQ4IC0yNi45NjUgMTAuOTIyIEMtMTMuODQ1IDEwLjQyIC0xMy44NDUgMTAuNDIgLTggNiBDLTEwLjMxIDUuMzQgLTEyLjYyIDQuNjggLTE1IDQgQy0xNSAzLjY3IC0xNSAzLjM0IC0xNSAzIEMtNi40MjkgMi44NTcgLTYuNDI5IDIuODU3IC0zIDQgQy0zIDMuMzQgLTMgMi42OCAtMyAyIEMtMi4wMSAxLjM0IC0xLjAyIDAuNjggMCAwIFogIiBmaWxsPSIjRDM5QzlGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NDUsMjkzKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzEuNjcgMS40OTUgMS42NyAxLjQ5NSAwIDQgQy0wLjQ4NyA2LjAwNSAtMC40ODcgNi4wMDUgLTAuODE2IDguMjczIEMtMC45NDEgOS4wOTggLTEuMDY1IDkuOTIzIC0xLjE5MyAxMC43NzMgQy0xLjMxNSAxMS42MzIgLTEuNDM3IDEyLjQ5IC0xLjU2MiAxMy4zNzUgQy0zLjcxIDI3LjkxMiAtMy43MSAyNy45MTIgLTYuNTYyIDMyLjgxMiBDLTcuMDE4IDMzLjYwMyAtNy40NzMgMzQuMzkzIC03Ljk0MSAzNS4yMDcgQy04LjI5MSAzNS43OTkgLTguNjQgMzYuMzkgLTkgMzcgQy05LjY2IDM2LjY3IC0xMC4zMiAzNi4zNCAtMTEgMzYgQy0xMC42NjIgMzUuNTgyIC0xMC4zMjUgMzUuMTY1IC05Ljk3NyAzNC43MzQgQy00LjM4IDI2LjUxNyAtNC41OTIgMTYuNjIyIC00IDcgQy00LjY2IDYuNjcgLTUuMzIgNi4zNCAtNiA2IEMtNC4wMiA0LjAyIC0yLjA0IDIuMDQgMCAwIFogIiBmaWxsPSIjQUM1QzY3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4OTAsMjM1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuODU2IDEuNTIxIDAuNzEgMy4wNDIgMC41NjIgNC41NjIgQzAuNDgxIDUuNDA5IDAuNCA2LjI1NiAwLjMxNiA3LjEyOSBDMC4wOTMgOS4xNTQgLTAuMTg0IDExLjE3NCAtMC41IDEzLjE4OCBDLTEuMTIzIDE3LjkzNSAtMS4zNTMgMjIuNjU3IC0xLjU2MiAyNy40MzggQy0xLjYwNiAyOC4zNiAtMS42NDkgMjkuMjgyIC0xLjY5MyAzMC4yMzIgQy0xLjc5OSAzMi40ODggLTEuOTAxIDM0Ljc0NCAtMiAzNyBDLTQuNCAzMy40IC00LjMwNiAzMC43ODMgLTQuMjUgMjYuNjI1IEMtNC4yNDUgMjUuOTE3IC00LjIzOSAyNS4yMDkgLTQuMjM0IDI0LjQ3OSBDLTQuMDg1IDE2LjA5OSAtMy4zNzEgNy43NDggMCAwIFogIiBmaWxsPSIjQTg3RTgwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0MDgsMzg5KSIvPg0KPHBhdGggZD0iTTAgMCBDMi42NCAwLjMzIDUuMjggMC42NiA4IDEgQzggMS42NiA4IDIuMzIgOCAzIEM4Ljk5IDIuNjcgOS45OCAyLjM0IDExIDIgQzEzLjgwOCAyLjk0IDE2LjQyMSAzLjk0NyAxOS4xMjUgNS4xMjUgQzE5Ljg2NiA1LjQyMSAyMC42MDcgNS43MTggMjEuMzcxIDYuMDIzIEMyMy4zOTIgNi44OTUgMjUuMjAzIDcuNzI5IDI3IDkgQzI3Ljk5MiAxMS43NDIgMjcuOTkyIDExLjc0MiAyOCAxNCBDMjcuMTc1IDEzLjgzNSAyNy4xNzUgMTMuODM1IDIzIDEzIEMyMyAxMi4zNCAyMyAxMS42OCAyMyAxMSBDMTUuNDEgNy43IDcuODIgNC40IDAgMSBDMCAwLjY3IDAgMC4zNCAwIDAgWiAiIGZpbGw9IiNFOUQ4REIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDcxNywyNDIpIi8+DQo8cGF0aCBkPSJNMCAwIEMxIDIgMSAyIDAuNjI1IDUuNzUgQzAuNTY1IDguNTE1IDAuNjUzIDkuNTk4IDIuNDg0IDExLjcxOSBDMy43MTQgMTIuNzE1IDQuOTc3IDEzLjY3MSA2LjI3MyAxNC41NzggQzkuMTk5IDE2Ljk4NyA5LjkyNiAxOS4yOTEgMTAuMzEyIDIzIEM5Ljk1OCAyNi40MDEgOS41ODUgMjcuNzU5IDcgMzAgQzQgMzAuNDM4IDQgMzAuNDM4IDEgMzAgQzAuMDEgMjkuMDEgLTAuOTggMjguMDIgLTIgMjcgQzAuOTcgMjcgMy45NCAyNyA3IDI3IEM3LjUyNSAyMS44MzcgNy41MjUgMjEuODM3IDcgMTkgQzQuMTg4IDE2LjM3NSA0LjE4OCAxNi4zNzUgMSAxNCBDLTEuNDc2IDEwLjMyNSAtMi4wNDIgOC42NDMgLTEuNzUgNC4xODggQy0xIDEgLTEgMSAwIDAgWiAiIGZpbGw9IiNBODU1NUYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUxNCw2MTUpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC41MyA0LjUwOCAtMi4yNTIgNy40MiAtNSAxMSBDLTUuNjYgMTEgLTYuMzIgMTEgLTcgMTEgQy03LjMzIDkuMzUgLTcuNjYgNy43IC04IDYgQy05Ljk4IDYuMzMgLTExLjk2IDYuNjYgLTE0IDcgQy05LjkzOCAyLjQ3IC02LjE3NSAwIDAgMCBaICIgZmlsbD0iI0IwNUQ2QSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODkwLDIyMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNDM4IDAuMzc1IDIuNDM4IDAuMzc1IDUgMSBDNS4zMyAxLjY2IDUuNjYgMi4zMiA2IDMgQzQgNiA0IDYgMiA3IEMyLjMzIDguMzIgMi42NiA5LjY0IDMgMTEgQzAuMzk0IDExLjkzMSAtMC42NDIgMTIuMTQ5IC0zLjI1IDExLjA2MiBDLTMuODI3IDEwLjcxMiAtNC40MDUgMTAuMzYxIC01IDEwIEMtNC4zNCA5LjM0IC0zLjY4IDguNjggLTMgOCBDLTMuNjYgNi42OCAtNC4zMiA1LjM2IC01IDQgQy0zLjY4IDQgLTIuMzYgNCAtMSA0IEMtMS45OSAzLjY3IC0yLjk4IDMuMzQgLTQgMyBDLTQgMi4zNCAtNCAxLjY4IC00IDEgQy0zLjM0IDEuMTY1IC0zLjM0IDEuMTY1IDAgMiBDMCAxLjM0IDAgMC42OCAwIDAgWiAiIGZpbGw9IiNFNEMwQzEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYzNCwxOTQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4wNTkgMy40NTggMS4wOTQgNi45MTYgMS4xMjUgMTAuMzc1IEMxLjE0MiAxMS4zNDEgMS4xNTkgMTIuMzA2IDEuMTc2IDEzLjMwMSBDMS4yMTkgMTkuNzc3IDAuNTMyIDI1LjcwNyAtMSAzMiBDLTYuNTg1IDIzLjYyMyAtMS42MSA5LjMzNCAwIDAgWiAiIGZpbGw9IiNFRkIwQjAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYyNSwxNzcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjE2NSAwLjMzIDAuMTY1IDAuMzMgMSAyIEMwLjM1IDIuMTMxIC0wLjI5OSAyLjI2MSAtMC45NjkgMi4zOTYgQy0zLjk2IDMuMDAzIC02Ljk0OSAzLjYyNiAtOS45MzggNC4yNSBDLTEwLjk1OSA0LjQ1NSAtMTEuOTgxIDQuNjYgLTEzLjAzMyA0Ljg3MSBDLTE4LjgyNyA2LjA5MyAtMjMuODQ3IDcuNTgxIC0yOS4wNjUgMTAuNDE3IEMtMzEgMTEgLTMxIDExIC0zMy4yNSAxMC4xMDYgQy0zMy44MjcgOS43NDEgLTM0LjQwNSA5LjM3NiAtMzUgOSBDLTMxLjY5IDcuODY3IC0yOC4zNzcgNi43NDUgLTI1LjA2MiA1LjYyNSBDLTI0LjEzNiA1LjMwOCAtMjMuMjEgNC45OTEgLTIyLjI1NiA0LjY2NCBDLTcuMDU4IC0wLjQ1NSAtNy4wNTggLTAuNDU1IDAgMCBaICIgZmlsbD0iI0I2ODI4OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTE3LDQxKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzEuMjg4IDE3LjU2OSAxLjI4OCAxNy41NjkgLTIgMjUgQy0xLjM0IDI1LjMzIC0wLjY4IDI1LjY2IDAgMjYgQy0wLjMzIDI4LjY0IC0wLjY2IDMxLjI4IC0xIDM0IEMtMS4zMyAzNCAtMS42NiAzNCAtMiAzNCBDLTIuOTg4IDI3LjQ2MyAtMy4xMTkgMjEuMTA0IC0zLjA2MiAxNC41IEMtMy4wNTggMTMuNDg3IC0zLjA1MyAxMi40NzQgLTMuMDQ5IDExLjQzIEMtMy4wMzcgOC45NTMgLTMuMDIxIDYuNDc3IC0zIDQgQy0yLjM0IDQuNjYgLTEuNjggNS4zMiAtMSA2IEMtMC42NyA0LjAyIC0wLjM0IDIuMDQgMCAwIFogIiBmaWxsPSIjRjFCMEI0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NTIsNTY3KSIvPg0KPHBhdGggZD0iTTAgMCBDLTMuNDkgMS44MzMgLTYuOTkzIDMuNjM3IC0xMC41IDUuNDM4IEMtMTEuNDgyIDUuOTU0IC0xMi40NjUgNi40NyAtMTMuNDc3IDcuMDAyIEMtMTkuMTA3IDkuODc0IC0yMy42NjQgMTEuNzA2IC0zMCAxMiBDLTI3LjM4MiA4LjkxIC0yNC4zMzMgNy41NDggLTIwLjY4OCA1Ljg3NSBDLTE5LjU3OCA1LjM1NyAtMTguNDY4IDQuODM5IC0xNy4zMjQgNC4zMDUgQy0xNCAzIC0xNCAzIC0xMC42NDUgMi40NDUgQy0xMC4yMDggMi4zNzIgLTEwLjIwOCAyLjM3MiAtOCAyIEMtNy42NyAxLjM0IC03LjM0IDAuNjggLTcgMCBDLTQuMDI2IC0xLjA5IC0zLjExNiAtMS4wMzkgMCAwIFogIiBmaWxsPSIjRjdERURCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNzQsMjM5KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwIDEuMzIgMCAyIDAgQzEuODM1IDAuODA0IDEuNjcgMS42MDkgMS41IDIuNDM4IEMtMC4wODQgMTMuNzI0IC0wLjA4NCAxMy43MjQgMy41IDE5LjMxMiBDNi44ODIgMjQuNjg2IDYuNDY5IDI5LjgzNyA2IDM2IEM1LjM0IDM2IDQuNjggMzYgNCAzNiBDNC4wNyAzNS4zMjIgNC4xMzkgMzQuNjQ0IDQuMjExIDMzLjk0NSBDNC42MjUgMjYuODM1IDMuMjczIDIzLjI1MyAtMC42NTYgMTcuNDE0IEMtMy40MzYgMTIuNDIgLTIuNDg1IDcuNzI5IC0xIDIuNDM4IEMtMC42NyAxLjYzMyAtMC4zNCAwLjgyOSAwIDAgWiAiIGZpbGw9IiNBNTU3NUUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQyNCw0MjIpIi8+DQo8cGF0aCBkPSJNMCAwIEM1Ljg3NSAwLjg3NSA1Ljg3NSAwLjg3NSA3IDIgQzkuNjcxIDIuMTQxIDEyLjMyNCAyLjA0MiAxNSAyIEMxMiA0IDEyIDQgMTAgNSBDMTEuNjUgNS4zMyAxMy4zIDUuNjYgMTUgNiBDMTUgNi42NiAxNSA3LjMyIDE1IDggQzEwLjMxIDkuMTE3IDcuNDYyIDguODA2IDMgNyBDMyA2LjM0IDMgNS42OCAzIDUgQzIuMDEgNC4zNCAxLjAyIDMuNjggMCAzIEMwIDIuMDEgMCAxLjAyIDAgMCBaICIgZmlsbD0iI0IxNjI2QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODM0LDE5OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzcuNjg0IDAuMzI1IDE0LjAzMSAyLjE3OCAyMS4xMjUgNS4wNjIgQzIyLjA4MSA1LjQ0IDIzLjAzOCA1LjgxNyAyNC4wMjMgNi4yMDUgQzI2LjM1NCA3LjEyNiAyOC42NzkgOC4wNTcgMzEgOSBDMzAuMDEgOS42NiAyOS4wMiAxMC4zMiAyOCAxMSBDMjYuMTUgMTAuNiAyNi4xNSAxMC42IDI0LjA4NiA5LjY5OSBDMjMuMzI0IDkuMzgxIDIyLjU2MiA5LjA2NCAyMS43NzcgOC43MzYgQzIwLjk4NSA4LjM5IDIwLjE5MiA4LjA0NCAxOS4zNzUgNy42ODggQzEzLjEzNSA0Ljk3NSA3LjgxNyAzLjQ2OSAxIDMgQzAuNjcgMi4wMSAwLjM0IDEuMDIgMCAwIFogIiBmaWxsPSIjQkI4NThBIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MjQsMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4wNjEgMC42NjQgMS4xMjEgMS4zMjggMS4xODQgMi4wMTIgQzEuMjY3IDIuODk1IDEuMzUxIDMuNzc4IDEuNDM4IDQuNjg4IEMxLjUyMSA1LjYwNSAxLjYwNSA2LjUyMyAxLjY5MSA3LjQ2OSBDMiAxMCAyIDEwIDIuODc1IDEyLjY4OCBDMy4wODUgMTYuNTc1IDAuNDAxIDE5LjExNyAtMiAyMiBDLTIgMTkgLTIgMTkgLTEgMTYgQy0yLjIxNyAxNi4zMyAtMy40MzQgMTYuNjYgLTQuNjg4IDE3IEMtNy44NzIgMTcuODAzIC0xMC42OTcgMTguMjA2IC0xNCAxOCBDLTEzLjY3IDE3LjM0IC0xMy4zNCAxNi42OCAtMTMgMTYgQy0xMC40NDYgMTUuNjg1IC03LjkxOSAxNS42MiAtNS4zNDggMTUuNTM5IEMtMyAxNSAtMyAxNSAtMS43MjMgMTMuMzIgQy0wLjg3NSAxMC41OTkgLTAuNTc4IDguMDkyIC0wLjM3NSA1LjI1IEMtMC4zIDQuMjY1IC0wLjIyNSAzLjI4IC0wLjE0OCAyLjI2NiBDLTAuMDk5IDEuNTE4IC0wLjA1IDAuNzcgMCAwIFogIiBmaWxsPSIjQzA2ODcyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MjcsNTAyKSIvPg0KPHBhdGggZD0iTTAgMCBDMS4zMiAwIDIuNjQgMCA0IDAgQzQuMzMgMC45OSA0LjY2IDEuOTggNSAzIEM1LjY2IDIuNjcgNi4zMiAyLjM0IDcgMiBDOC43NjUgNS4wODggOSA2LjIzMyA5IDEwIEM4LjM0IDEwIDcuNjggMTAgNyAxMCBDNi42NyAxMC42NiA2LjM0IDExLjMyIDYgMTIgQzQuNjggMTEuNjcgMy4zNiAxMS4zNCAyIDExIEMxLjM0IDcuMzcgMC42OCAzLjc0IDAgMCBaICIgZmlsbD0iI0MwNzE4MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjgsMjY1KSIvPg0KPHBhdGggZD0iTTAgMCBDMS4zMiAwLjY2IDIuNjQgMS4zMiA0IDIgQzMuNzUgNC4zNzUgMy43NSA0LjM3NSAzIDcgQzEuMDYyIDguMTg4IDEuMDYyIDguMTg4IC0xIDkgQy0xLjY2IDkuNjYgLTIuMzIgMTAuMzIgLTMgMTEgQy0zLjk5IDEwLjY3IC00Ljk4IDEwLjM0IC02IDEwIEMtNi44NzUgOC4xMjUgLTYuODc1IDguMTI1IC03IDYgQy01LjExMSAzLjUxNCAtMi41MTggMS44MjQgMCAwIFogIiBmaWxsPSIjRjFDQ0M2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMjMsMjI5KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwIDEuMzIgMCAyIDAgQzIuOTkgMi42NCAzLjk4IDUuMjggNSA4IEM1IDYuMzUgNSA0LjcgNSAzIEM3LjExNiA1LjU3NiA4LjY3MyA3LjYyNSA5IDExIEM4LjY3IDExLjQ5NSA4LjY3IDExLjQ5NSA3IDE0IEM3Ljg3NSAxNi42ODggNy44NzUgMTYuNjg4IDkgMTkgQzQuNzYxIDE1LjIzMiAyLjAwMiAxMS4zNDUgMCA2IEMwIDUuMDEgMCA0LjAyIDAgMyBDLTAuNjYgMi42NyAtMS4zMiAyLjM0IC0yIDIgQy0xLjM0IDEuMzQgLTAuNjggMC42OCAwIDAgWiAiIGZpbGw9IiNFM0MwQzAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYzMywxNTgpIi8+DQo8cGF0aCBkPSJNMCAwIEM0LjA2OSAxLjQ2MSA3LjQ0IDMuNDY1IDExLjA2MiA1LjgxMiBDMTcuMDkzIDkuNjQyIDIzLjMwMiAxMi40OSAzMCAxNSBDMzAgMTUuMzMgMzAgMTUuNjYgMzAgMTYgQzI0LjE0NSAxNi42MiAyMC41MTIgMTQuNTc0IDE1LjU2MiAxMS44MTIgQzE0LjgzNyAxMS40MjUgMTQuMTEyIDExLjAzOCAxMy4zNjUgMTAuNjM5IEM4LjY0OCA4LjA3NSA0LjIyOSA1LjMxNSAwIDIgQzAgMS4zNCAwIDAuNjggMCAwIFogIiBmaWxsPSIjQjE4MTg1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNTAsMTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDMiAzIDIgMyAxLjg3NSA1LjQzOCBDMC44MjIgOC41MjIgLTAuNjc3IDkuNzQ2IC0zIDEyIEMtNS4yODMgMTUuODMyIC02LjM5NSAxOC41MjYgLTYgMjMgQy00LjM1IDIzLjMzIC0yLjcgMjMuNjYgLTEgMjQgQy0xLjMzIDI0LjY2IC0xLjY2IDI1LjMyIC0yIDI2IEMtNC4zNzUgMjYuMTI1IC00LjM3NSAyNi4xMjUgLTcgMjYgQy05IDI0IC05IDI0IC05LjYyNSAyMC41IEMtOS41NTcgMTUuMTk2IC02LjMwOCAxMi4yMTUgLTIuODQ4IDguNDkyIEMtMC43MTUgNS42MTUgLTAuMzIyIDMuNTI4IDAgMCBaICIgZmlsbD0iI0E2NTI1NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDU5LDYxOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzQuNzQ4IDAuNjY5IDguNzQzIDIuNTI4IDEzLjA2MiA0LjUgQzE0LjQ2OSA1LjEzOCAxNS44NzYgNS43NzQgMTcuMjg1IDYuNDA2IEMxNy41OTQgNi41NDcgMTcuNTk0IDYuNTQ3IDE5LjE1NiA3LjI2IEMyMS4wODEgOC4wMzMgMjIuOTc5IDguNTQyIDI1IDkgQzI1LjMzIDguMzQgMjUuNjYgNy42OCAyNiA3IEMyNS4wMzEgNi44NzYgMjQuMDYxIDYuNzUyIDIzLjA2MiA2LjYyNSBDMjIuMDUyIDYuNDE5IDIxLjA0MSA2LjIxMiAyMCA2IEMxOS42NyA1LjM0IDE5LjM0IDQuNjggMTkgNCBDMjEuNzYzIDQuNTIzIDI0LjMyNiA1LjEwOSAyNyA2IEMyNyA4Ljk3IDI3IDExLjk0IDI3IDE1IEMyNi42NyAxNC4wMSAyNi4zNCAxMy4wMiAyNiAxMiBDMjQuMDIxIDExLjMwNiAyMi4wMzUgMTAuNjI4IDIwLjAyNyAxMC4wMiBDMTYuMDkxIDguNjk0IDEyLjMwOSA3LjA4OSA4LjUgNS40MzggQzguMTQxIDUuMjg1IDguMTQxIDUuMjg1IDYuMzIyIDQuNTEzIEMxLjEyIDIuMjQgMS4xMiAyLjI0IDAgMCBaICIgZmlsbD0iI0RDQzJDNCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzE4LDI1MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuMDc1IDEuNDMzIDUuNzEyIDMuMTQxIDguNDQxIDUuMTUyIEM4Ljg1NyA1LjQ1OCA4Ljg1NyA1LjQ1OCAxMC45NTkgNy4wMDYgQzExLjgxOCA3LjY0MyAxMi42NzcgOC4yODEgMTMuNTYyIDguOTM4IEMxNC40MjYgOS41NzEgMTUuMjg5IDEwLjIwNSAxNi4xNzggMTAuODU3IEMyMy4xNzQgMTYuMDI3IDIzLjE3NCAxNi4wMjcgMjYgMTkgQzIyLjA2OSAxOC40MzUgMTkuNDY2IDE3LjI4NiAxNi4xODggMTUuMDYyIEMxNS4zOTcgMTQuNTM4IDE0LjYwNyAxNC4wMTMgMTMuNzkzIDEzLjQ3MyBDMTMuMjAxIDEyLjk4NyAxMi42MSAxMi41MDEgMTIgMTIgQzEyIDExLjM0IDEyIDEwLjY4IDEyIDEwIEMxMS4yOTkgOS43NzMgMTAuNTk3IDkuNTQ2IDkuODc1IDkuMzEyIEM2LjI0MyA3LjY1NSAzLjkyNiA1LjcyNiAxIDMgQzAuNjcgMi4wMSAwLjM0IDEuMDIgMCAwIFogIiBmaWxsPSIjRUNDOUNCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2NjAsMjA4KSIvPg0KPHBhdGggZD0iTTAgMCBDLTUuOTU2IDIuNDUxIC0xMS41NzQgMy44MjkgLTE3LjkzOCA0Ljc1IEMtMTguNzggNC44ODggLTE5LjYyMiA1LjAyNiAtMjAuNDkgNS4xNjggQy0yNi4yNDggNi4wMjggLTMxLjI0MSA1Ljg2IC0zNyA1IEMtMzcgNC42NyAtMzcgNC4zNCAtMzcgNCBDLTM2LjQzNyAzLjk0NSAtMzYuNDM3IDMuOTQ1IC0zMy41OSAzLjY2OCBDLTI0LjU5MiAyLjc1MSAtMTUuODU2IDEuNTE1IC03LjAzOSAtMC41MTIgQy00LjExNiAtMC45ODEgLTIuNzU0IC0wLjgwNyAwIDAgWiAiIGZpbGw9IiNBOTU4NjAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUzMywxMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMiAzIC0yIDMgLTQuOTA2IDMuNjYgQy02LjA5MiAzLjc5MyAtNy4yNzggMy45MjYgLTguNSA0LjA2MiBDLTE0LjQwOSA0Ljc4NyAtMjAuMTg0IDUuNzQgLTI2IDcgQy0yNS42NyA2LjAxIC0yNS4zNCA1LjAyIC0yNSA0IEMtMTcuMTk3IDAuNzkxIC04LjM3MiAtMC4yMDkgMCAwIFogIiBmaWxsPSIjQjk1RjZCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MzMsNTUpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjYzMyAwLjM2OSAxMi44MDMgMi45NTEgMTguODc1IDUuNDM4IEMxOS4yNDQgNS41ODggMTkuMjQ0IDUuNTg4IDIxLjEwOSA2LjM0OCBDMjQuNzYyIDcuODg2IDI3Ljk1NyA5LjM5NiAzMSAxMiBDMjggMTMgMjggMTMgMjYuMDQ3IDEyLjE4IEMyNS4yODkgMTEuNzQ5IDI0LjUzMSAxMS4zMTkgMjMuNzUgMTAuODc1IEMxOC4xMTkgNy44OTQgMTIuMzc1IDYuMDIyIDYuMzIgNC4xMTMgQzMuNzEgMy4yMzggMS40MDIgMi4zMjIgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0JCOEE4RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODc2LDQ2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC45OSAwLjMzIDEuOTggMC42NiAzIDEgQzIuNjcgMy45NyAyLjM0IDYuOTQgMiAxMCBDMS4wMSAxMC4zMyAwLjAyIDEwLjY2IC0xIDExIEMtMS45NDkgMTMuMjg1IC0xLjk0OSAxMy4yODUgLTIuNjg4IDE2LjA2MiBDLTIuOTM5IDE2Ljk4MiAtMy4xOSAxNy45MDEgLTMuNDQ5IDE4Ljg0OCBDLTMuNjMxIDE5LjU1OCAtMy44MTMgMjAuMjY4IC00IDIxIEMtNC4zMyAyMSAtNC42NiAyMSAtNSAyMSBDLTMuOTQ4IDMuOTQ4IC0zLjk0OCAzLjk0OCAwIDAgWiAiIGZpbGw9IiNGNkJFQkUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ3NiwzNjQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMSA0LjYyIDEgOS4yNCAxIDE0IEMxLjY2IDE0IDIuMzIgMTQgMyAxNCBDMyAxMS4zNiAzIDguNzIgMyA2IEMzLjk5IDYuMzMgNC45OCA2LjY2IDYgNyBDNiA3Ljk5IDYgOC45OCA2IDEwIEM1LjM0IDEwIDQuNjggMTAgNCAxMCBDMy45MTggMTEuMTE0IDMuODM1IDEyLjIyOCAzLjc1IDEzLjM3NSBDMyAxNyAzIDE3IDAuOTM4IDE4LjQzOCBDMC4yOTggMTguNjIzIC0wLjM0MSAxOC44MDkgLTEgMTkgQy0xLjk5IDE4LjM0IC0yLjk4IDE3LjY4IC00IDE3IEMtNCAxNS42OCAtNCAxNC4zNiAtNCAxMyBDLTIgMTQgLTIgMTQgLTEgMTUgQy0xLjAxMiAxNC40MiAtMS4wMjMgMTMuODQgLTEuMDM1IDEzLjI0MiBDLTEuMDg4IDguNyAtMC45MTggNC40NzMgMCAwIFogIiBmaWxsPSIjQzE3RDhBIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MTAsMjY3KSIvPg0KPHBhdGggZD0iTTAgMCBDMi42NCAwIDUuMjggMCA4IDAgQzcuNzgzIDAuMzQgNy43ODMgMC4zNCA2LjY4OCAyLjA2MiBDMy4xNTcgOC4yMDggMS41MDkgMTMuNDUgMC44MTIgMjAuNDM4IEMwLjczMSAyMS4xNjkgMC42NDkgMjEuOTAxIDAuNTY0IDIyLjY1NCBDMC4zNjcgMjQuNDM1IDAuMTgyIDI2LjIxNyAwIDI4IEMtMi4xMjIgMjQuMTQzIC0yLjMwNSAyMS40MjkgLTIgMTcgQy0xLjY3IDE2LjA5MyAtMS4zNCAxNS4xODUgLTEgMTQuMjUgQzAuNDU2IDkuNTE4IDAuMTU3IDQuOTE0IDAgMCBaICIgZmlsbD0iI0UyQTlBOCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTQsMjIyKSIvPg0KPHBhdGggZD0iTTAgMCBDMS45NTMgMi45MjkgMi43NTQgNS4wODEgMy42ODggOC40MzggQzMuOTU5IDkuMzg1IDQuMjMxIDEwLjMzMiA0LjUxMiAxMS4zMDkgQzQuOTk4IDEzLjk4OSA0Ljg5NCAxNS40NjMgNCAxOCBDMSAxOCAxIDE4IC0yIDE2IEMtMi4xODggMTIuMzc1IC0yLjE4OCAxMi4zNzUgLTIgOSBDLTEuNjcgOSAtMS4zNCA5IC0xIDkgQy0wLjY3IDYuMDMgLTAuMzQgMy4wNiAwIDAgWiAiIGZpbGw9IiNCQjY0NkQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ0MCwxOTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMTguMDIyIDguNTIzIC0xOC4wMjIgOC41MjMgLTI5IDggQy0yNS44MTIgNS44NzUgLTIzLjczNSA1LjQ5OCAtMjAgNSBDLTE5LjY3IDQuMDEgLTE5LjM0IDMuMDIgLTE5IDIgQy0xOC4zNCAyIC0xNy42OCAyIC0xNyAyIEMtMTcgMi42NiAtMTcgMy4zMiAtMTcgNCBDLTE2LjEwOCAzLjYyNyAtMTUuMjE2IDMuMjU1IC0xNC4yOTcgMi44NzEgQy0xMy4xMjYgMi4zOTggLTExLjk1NiAxLjkyNSAtMTAuNzUgMS40MzggQy05LjU5IDAuOTYyIC04LjQzIDAuNDg2IC03LjIzNCAtMC4wMDQgQy00LjEzNyAtMC45NTggLTIuOTI3IC0xLjIxIDAgMCBaICIgZmlsbD0iI0FCNzg3RSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzExLDEzOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTEgMC4xMDIgMS44MiAwLjIwNCAyLjc1OCAwLjMwOSBDMy40NTYgMC4zOTIgNC4xNTUgMC40NzYgNC44NzUgMC41NjIgQzIuMjAyIDIuMzQ0IC0wLjE4OCAzLjQ5OSAtMy4xMjUgNC43NSBDLTguMzkgNy4wODggLTEzLjA1OSA5Ljk2NiAtMTcuODEyIDEzLjIwNyBDLTIwLjEyNSAxNC41NjIgLTIwLjEyNSAxNC41NjIgLTIzLjEyNSAxNC41NjIgQy0xNC44MzYgNy45NzEgLTE0LjgzNiA3Ljk3MSAtMTEuMTg4IDUuODc1IEMtOC44MDMgNC4zNTcgLTguMjI5IDMuMTA5IC03LjEyNSAwLjU2MiBDLTQuNTAyIC0wLjc0OSAtMi44OTUgLTAuMzM0IDAgMCBaICIgZmlsbD0iI0E5NTI1RSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTk4LjEyNSwxMjQuNDM3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC4zMyAwIDAuNjYgMCAxIEMtMC41MDggMS4wOTEgLTAuNTA4IDEuMDkxIC0zLjA3OCAxLjU1MSBDLTExLjQ3MiAzLjA3NiAtMTkuNzUyIDQuNzk3IC0yOCA3IEMtMjggNi4wMSAtMjggNS4wMiAtMjggNCBDLTE4LjMxOSAwLjQ1IC0xMC40MjEgLTEuOTkzIDAgMCBaICIgZmlsbD0iI0YwQURBRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTc1LDExMCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzYuNjA4IDEuMjY3IDEyLjMzNSAzLjE5NSAxOC40MzggNiBDMTkuMjM5IDYuMzU2IDIwLjA0IDYuNzEyIDIwLjg2NSA3LjA3OCBDMjYuNzIzIDkuNzIzIDI2LjcyMyA5LjcyMyAyOSAxMiBDMjUuMTY3IDEzLjI3OCAyMy42ODcgMTIuMTE5IDIwLjE5NyAxMC4zOTUgQzE5LjQ1MSAxMC4wMTcgMTguNzA2IDkuNjM5IDE3LjkzOCA5LjI1IEMxMS43NDkgNi4yMTMgNS43NCAzLjU5IC0xIDIgQy0wLjY3IDEuMzQgLTAuMzQgMC42OCAwIDAgWiAiIGZpbGw9IiNCQTg3OEQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE2NSw0NCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMzIgMCAyLjY0IDAgNCAwIEM0LjMzIDEuMzIgNC42NiAyLjY0IDUgNCBDNy42NCA0LjMzIDEwLjI4IDQuNjYgMTMgNSBDMTMgNi42NSAxMyA4LjMgMTMgMTAgQzEyLjAxIDEwLjMzIDExLjAyIDEwLjY2IDEwIDExIEMxMCAxMC4zNCAxMCA5LjY4IDEwIDkgQzguMDIgOSA2LjA0IDkgNCA5IEMyLjY4IDYuMDMgMS4zNiAzLjA2IDAgMCBaICIgZmlsbD0iI0Q0OTQ5NSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODYyLDIxMykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuNTQxIDAuMDQzIDMuMDg0IDAuMDQgNC42MjUgMCBDOS44MDcgLTAuMDYyIDE0Ljg1OCAwLjM4NyAyMCAxIEMyMCAxLjMzIDIwIDEuNjYgMjAgMiBDMTQuNTQyIDIuOTkyIDkuMzEzIDMuMDUxIDMuNzcgMi45MzggQzEgMyAxIDMgLTEuMTI5IDMuNTU5IEMtNC4yODUgNC4zMDMgLTYuOTk1IDIuOTgyIC0xMCAyIEMtNi4wODMgLTAuNjEyIC00LjM5MiAtMS4xNzUgMCAwIFogIiBmaWxsPSIjRDk5NjlBIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyODcsMTQwKSIvPg0KPHBhdGggZD0iTTAgMCBDMS4zMiAwIDIuNjQgMCA0IDAgQzQgMC42NiA0IDEuMzIgNCAyIEM1Ljk4IDIgNy45NiAyIDEwIDIgQzEwLjY2IDMuNjUgMTEuMzIgNS4zIDEyIDcgQzguNTI3IDguMTU4IDUuNjM5IDguMDY5IDIgOCBDMiA3LjAxIDIgNi4wMiAyIDUgQy0wLjY0IDUgLTMuMjggNSAtNiA1IEMtNiA0LjY3IC02IDQuMzQgLTYgNCBDLTQuMzUgMy42NyAtMi43IDMuMzQgLTEgMyBDLTAuNjcgMi4wMSAtMC4zNCAxLjAyIDAgMCBaICIgZmlsbD0iI0U0OTE5QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODUzLDE5NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC42NiAxLjMyIDEuMzIgMiAyIEMtMC4wNCAzLjI3NCAtMi4wODIgNC41NDQgLTQuMTI1IDUuODEyIEMtNC42OTUgNi4xNjkgLTUuMjY1IDYuNTI1IC01Ljg1MiA2Ljg5MyBDLTE1LjcxMyAxMyAtMTUuNzEzIDEzIC0xOSAxMyBDLTE4LjQzOCAxMC42ODggLTE4LjQzOCAxMC42ODggLTE3IDggQy0xNCA2LjUgLTE0IDYuNSAtMTIuMTUyIDUuODI0IEMtOS41MjggNC44MTkgLTcuMDY5IDMuNTgyIC00LjU2MiAyLjMxMiBDLTMuNjk4IDEuODc2IC0yLjgzMyAxLjQzOSAtMS45NDEgMC45ODggQy0xLjMwMSAwLjY2MiAtMC42NiAwLjMzNiAwIDAgWiAiIGZpbGw9IiNEQjhFOTgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDcyMCwxMjgpIi8+DQo8cGF0aCBkPSJNMCAwIEM1LjI3OCA0LjIzMiA5LjI1MiA4LjU4MSAxMy4xODggMTQuMDYyIEMxNC4yMDEgMTUuNDUgMTUuMjE1IDE2LjgzNiAxNi4yMyAxOC4yMjMgQzE2LjcgMTguODc0IDE3LjE3IDE5LjUyNSAxNy42NTQgMjAuMTk2IEMxOC44NDIgMjEuNzg4IDIwLjEyNyAyMy4zMDUgMjEuNDI2IDI0LjgwOSBDMjEuNjg2IDI1LjE3IDIxLjY4NiAyNS4xNyAyMyAyNyBDMjIuNjcgMjcuOTkgMjIuMzQgMjguOTggMjIgMzAgQzIxLjYxOCAyOS41MDcgMjEuMjM2IDI5LjAxNCAyMC44NDIgMjguNTA2IEMxOS4wNjIgMjYuMjEyIDE3LjI4MSAyMy45MTggMTUuNSAyMS42MjUgQzE0Ljg2MyAyMC44MDQgMTQuMjI2IDE5Ljk4MyAxMy41NyAxOS4xMzcgQzkuNTM3IDEzLjk0NyA1LjQ1NiA4LjgwOCAxLjI1OCAzLjc1IEMwIDIgMCAyIDAgMCBaICIgZmlsbD0iI0EyNzU3OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjAxLDY3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuNzUyIDYuOTMxIC0xLjI0MyAxMC45NCAtNiAxNiBDLTYuNjYgMTYuMzMgLTcuMzIgMTYuNjYgLTggMTcgQy04LjE5NiAxMi43ODEgLTcuODAyIDkuODMgLTYgNiBDLTUuMzQgNiAtNC42OCA2IC00IDYgQy0zLjY3IDUuMDEgLTMuMzQgNC4wMiAtMyAzIEMtMi4wMSAzLjMzIC0xLjAyIDMuNjYgMCA0IEMwIDIuNjggMCAxLjM2IDAgMCBaICIgZmlsbD0iI0Q4QThBQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODcyLDI3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuMTc4IC0wLjIwMyA5LjI0MiAtMC4yNiAxNCAyIEMxNS41OTkgMi41NTcgMTcuMjA0IDMuMDk3IDE4LjgxMiAzLjYyNSBDMTkuNjAzIDMuODg1IDIwLjM5MyA0LjE0NiAyMS4yMDcgNC40MTQgQzIxLjc5OSA0LjYwNyAyMi4zOSA0LjgwMSAyMyA1IEMyMyA1LjMzIDIzIDUuNjYgMjMgNiBDMTQuMTI2IDguMTQyIDcuODMgNC44NDMgMCAxIEMwIDAuNjcgMCAwLjM0IDAgMCBaICIgZmlsbD0iI0Y2RENEQyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzIyLDI0MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzYxIDAuMTI0IDAuMzYxIDAuMTI0IDIuMTg4IDAuNzUgQzIuMTg4IDIuNCAyLjE4OCA0LjA1IDIuMTg4IDUuNzUgQy0wLjk0NyA3LjYwOCAtMy4xODcgNy45NTEgLTYuODEyIDcuNzUgQy03LjE0MyA2LjQzIC03LjQ3MiA1LjExIC03LjgxMiAzLjc1IEMtMy41MDUgLTAuMzEyIC0zLjUwNSAtMC4zMTIgMCAwIFogIiBmaWxsPSIjRjZENkQxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MjMuODEyNSwyMjIuMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjY1MSAxLjUyNiA1LjkwMSAzLjcyNSA4LjYyNSA2LjU2MiBDMTIuODA2IDEwLjkwMyAxMi44MDYgMTAuOTAzIDE1IDEyIEMxNSAxMi42NiAxNSAxMy4zMiAxNSAxNCBDMTUuNjYgMTQuMzMgMTYuMzIgMTQuNjYgMTcgMTUgQzE3LjcyMiAxNi42NDQgMTguMzk0IDE4LjMxMSAxOSAyMCBDMTEuODQyIDE0LjgzMSA1LjI1MyA5LjE2NyAwIDIgQzAgMS4zNCAwIDAuNjggMCAwIFogIiBmaWxsPSIjRjlFMURFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MzUsMTg4KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuNzQ3IDcuODUyIC0xLjU3IDEyLjU5MiAtNiAxOSBDLTYuNTEzIDE5Ljc2MSAtNy4wMjYgMjAuNTIxIC03LjU1NSAyMS4zMDUgQy0xMC4yMzMgMjUuMDk0IC0xMi41NjkgMjguMjA0IC0xNyAzMCBDLTE3Ljk5IDI5LjY3IC0xOC45OCAyOS4zNCAtMjAgMjkgQy0xOS43NCAyOC44MyAtMTkuNzQgMjguODMgLTE4LjQyNiAyNy45NjkgQy0xMy4wODEgMjQuMjU0IC0xMC4xMzggMjAuNjI5IC03IDE1IEMtNi4xMDggMTMuNjQzIC01LjIxMiAxMi4yODkgLTQuMzEyIDEwLjkzOCBDLTIuMDY4IDcuMzc0IC0wLjkzOCA0LjA5NSAwIDAgWiAiIGZpbGw9IiNBQjg0ODMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIyOSwyNjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuNjYgMS4zMiAxLjMyIDIgMiBDLTMuODUzIDUuODYzIC05LjQ2OCA5LjM4NyAtMTYgMTIgQy0xOC42MzMgMTMuMzQ4IC0yMS4yNTMgMTQuNzE4IC0yMy44NjMgMTYuMTA5IEMtMjQuMjE2IDE2LjI1NiAtMjQuMjE2IDE2LjI1NiAtMjYgMTcgQy0yNi42NiAxNi42NyAtMjcuMzIgMTYuMzQgLTI4IDE2IEMtMTIuNzg4IDYuNjkgLTEyLjc4OCA2LjY5IC00Ljk1MyAyLjk3MyBDLTMgMiAtMyAyIDAgMCBaICIgZmlsbD0iI0YxRDZENSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjk3LDIxNikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuMTc2IDAuMDc5IDIuMzUxIDAuMTU3IDMuNTYyIDAuMjM4IEM2LjkzNCAwLjY3OSA5LjgyMiAxLjUwMSAxMyAyLjY4OCBDMTMgMy4wMTcgMTMgMy4zNDggMTMgMy42ODggQzEwLjE2NyAzLjcxNSA3LjMzMyAzLjczNCA0LjUgMy43NSBDNC4xMDQgMy43NTQgNC4xMDQgMy43NTQgMi4xMDIgMy43NzUgQy0zLjAyOCAzLjc5NiAtNy45MjMgMy40MjcgLTEzIDIuNjg4IEMtMTMgMi4wMjcgLTEzIDEuMzY3IC0xMyAwLjY4OCBDLTguNTI3IC0wLjIxOSAtNC41NDggLTAuMzM0IDAgMCBaICIgZmlsbD0iI0M4OEI5MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTEwLDE5LjMxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjMyIDAuMzMgMi42NCAwLjY2IDQgMSBDNCAxLjY2IDQgMi4zMiA0IDMgQzQuNDQzIDMuMTI0IDQuNDQzIDMuMTI0IDYuNjg4IDMuNzUgQzEwLjEzMiA1LjA1IDEyLjMzIDYuNDg3IDE1IDkgQzE1IDkuNjYgMTUgMTAuMzIgMTUgMTEgQzkuMjAzIDEwLjcxIDQuOTk4IDguMDc1IDEgNCBDMC4yNyAxLjgwMSAwLjI3IDEuODAxIDAgMCBaICIgZmlsbD0iI0RFQURBRCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTEyLDI5MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNDAyIDAuMDEgMC40MDIgMC4wMSAyLjQzOCAwLjA2MiBDMi40MzggMC43MjIgMi40MzggMS4zODIgMi40MzggMi4wNjIgQzEuNDk0IDIuNDI2IDAuNTUgMi43OSAtMC40MjIgMy4xNjQgQy03LjkxMiA2LjA4NiAtMTUuMTQzIDkuMjEgLTIyLjI3IDEyLjk2MSBDLTI0LjU2MiAxNC4wNjIgLTI0LjU2MiAxNC4wNjIgLTI2LjU2MiAxNC4wNjIgQy0yNi41NjIgMTMuNDAzIC0yNi41NjIgMTIuNzQzIC0yNi41NjIgMTIuMDYyIEMtMjUuODcxIDExLjczNSAtMjUuMTc5IDExLjQwNyAtMjQuNDY3IDExLjA2OSBDLTIxLjM1MiA5LjU5IC0xOC4yMzggOC4xMDcgLTE1LjEyNSA2LjYyNSBDLTE0LjAzNiA2LjEwOSAtMTIuOTQ4IDUuNTkyIC0xMS44MjYgNS4wNjEgQy0xMC43OTIgNC41NjcgLTkuNzU3IDQuMDc0IC04LjY5MSAzLjU2NiBDLTcuNzMzIDMuMTExIC02Ljc3NSAyLjY1NSAtNS43ODcgMi4xODYgQy0xLjUzMiAwLjAzNyAtMS41MzIgMC4wMzcgMCAwIFogIiBmaWxsPSIjREFCQ0JFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMTcuNTYyNSwyMTcuOTM3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMyLjA2MSAwLjYzOCAyLjEyMSAxLjI3NiAyLjE4NCAxLjkzNCBDMi4yNjcgMi43NiAyLjM1MSAzLjU4NiAyLjQzOCA0LjQzOCBDMi40NzggNC44NDkgMi40NzggNC44NDkgMi42ODQgNi45MzQgQzMgOSAzIDkgNCAxMCBDNC4wNzMgMTIuODYzIDQuMDkyIDE1LjcwMSA0LjA2MiAxOC41NjIgQzQuMDU4IDE5LjM2OSA0LjA1MyAyMC4xNzUgNC4wNDkgMjEuMDA2IEM0LjAzNyAyMy4wMDQgNC4wMTkgMjUuMDAyIDQgMjcgQzMuMzQgMjcgMi42OCAyNyAyIDI3IEMxLjY3IDIyLjA1IDEuMzQgMTcuMSAxIDEyIEMwLjY3IDEyIDAuMzQgMTIgMCAxMiBDMCA4LjA0IDAgNC4wOCAwIDAgWiAiIGZpbGw9IiNBRjVCNkIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwOSwyNTQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMC40NjYgNS44MTggLTAuNzM0IDEwLjcwNCAtMi44NzUgMTYuMTI1IEMtMy4xMzIgMTYuODAyIC0zLjM4OCAxNy40NzkgLTMuNjUyIDE4LjE3NiBDLTUuMjE3IDIyLjI0MiAtNi45ODcgMjYuMTMgLTkgMzAgQy0xMC41MTggMjYuMSAtOS40MTMgMjMuNzA4IC03LjkxIDE5LjkyMiBDLTcuNDU2IDE4Ljc2MiAtNy4wMDEgMTcuNjAyIC02LjUzMyAxNi40MDYgQy02LjA0OCAxNS4yIC01LjU2MyAxMy45OTMgLTUuMDYyIDEyLjc1IEMtNC44MjIgMTIuMTM5IC00LjgyMiAxMi4xMzkgLTMuNjA0IDkuMDQ3IEMtMi40MTIgNi4wMjcgLTEuMjExIDMuMDEyIDAgMCBaICIgZmlsbD0iI0E2N0Y4MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjE5LDIzMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuOTggMCAzLjk2IDAgNiAwIEM1LjY3IDAuOTkgNS4zNCAxLjk4IDUgMyBDNC42NyAzLjE2NSA0LjY3IDMuMTY1IDMgNCBDMy4zMyA0Ljk5IDMuNjYgNS45OCA0IDcgQzQuOTkgNi42NyA1Ljk4IDYuMzQgNyA2IEM3IDcuNjUgNyA5LjMgNyAxMSBDNi42NyAxMS4xNjUgNi42NyAxMS4xNjUgNSAxMiBDNSAxMS4wMSA1IDEwLjAyIDUgOSBDMi4zNiA4LjY3IC0wLjI4IDguMzQgLTMgOCBDLTMuMzMgNy4wMSAtMy42NiA2LjAyIC00IDUgQy0yLjM1IDQuMDEgLTAuNyAzLjAyIDEgMiBDMC42NyAxLjM0IDAuMzQgMC42OCAwIDAgWiAiIGZpbGw9IiNBQTVDNjUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg3MCwyMDkpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMi42OTQgMS40NTggLTUuMDU2IDIuMzI0IC04LjA2MiAyLjg3NSBDLTE0LjIyNiA0LjE1NSAtMjAuMzYyIDYuMTgxIC0yNiA5IEMtMjYuNjYgOC4zNCAtMjcuMzIgNy42OCAtMjggNyBDLTI3LjAxIDYuMzQgLTI2LjAyIDUuNjggLTI1IDUgQy0yNS42NiA0LjM0IC0yNi4zMiAzLjY4IC0yNyAzIEMtMjIuMjUgMS44NzUgLTIyLjI1IDEuODc1IC0yMCAzIEMtMTguMTEgMi41ODQgLTE2LjIzNiAyLjA5MyAtMTQuMzc1IDEuNTYyIEMtOS4zNjEgMC4yMzMgLTUuMTYyIC0wLjI5OCAwIDAgWiAiIGZpbGw9IiNDQzc1N0YiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgzMCw1OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMzLjY0NyAxLjYwNCA0LjI5MiAzLjIwOCA0LjkzOCA0LjgxMiBDNS4yOTcgNS43MDYgNS42NTcgNi41OTkgNi4wMjcgNy41MiBDNy43NiAxMS45MzkgNy45MzIgMTQuMzM5IDcgMTkgQzMuMzQxIDE0LjY3NiAyIDEwLjY1MSAyIDUgQzEuMzQgNSAwLjY4IDUgMCA1IEMtMC41NjIgMy4wNjIgLTAuNTYyIDMuMDYyIC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNBRTVFNkQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc2LDI0OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNDk0IDAuMjY3IDAuOTg3IDAuNTM0IDEuNDk2IDAuODA5IEM0LjkzOSAyLjQ0NyA4LjQ4OCAzLjc0IDEyLjA2MiA1LjA2MiBDMTIuNzgyIDUuMzMxIDEzLjUwMiA1LjYgMTQuMjQ0IDUuODc3IEMxNy4xNTEgNi45NTkgMjAuMDU3IDguMDE5IDIzIDkgQzIyLjY3IDkuOTkgMjIuMzQgMTAuOTggMjIgMTIgQzE5LjQ1NyAxMS4wNjcgMTYuOTE1IDEwLjEyOCAxNC4zNzUgOS4xODggQzEzLjY2MiA4LjkyNiAxMi45NDkgOC42NjUgMTIuMjE1IDguMzk2IEM4IDYuODMgMy45ODkgNS4wOTUgMCAzIEMwIDIuMDEgMCAxLjAyIDAgMCBaICIgZmlsbD0iI0YxRDVENiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzIxLDI0OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuODEyIDAuMjkzIDYuMzI5IDAuNTAxIDkuNDM4IDIuODEyIEMxMSA1IDExIDUgMTEgOSBDOS4zNSA4LjY3IDcuNyA4LjM0IDYgOCBDNiA3LjM0IDYgNi42OCA2IDYgQzUuMTk2IDUuNzUyIDQuMzkxIDUuNTA1IDMuNTYyIDUuMjUgQzEgNCAxIDQgMC4xODggMS44NzUgQzAuMTI2IDEuMjU2IDAuMDY0IDAuNjM3IDAgMCBaICIgZmlsbD0iI0YyQ0RDOCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjA4LDIzOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuODkyIDAuMDA5IDEuNzg0IDAuMDE4IDIuNzAzIDAuMDI3IEMzLjM3OSAwLjAzOSA0LjA1NCAwLjA1MSA0Ljc1IDAuMDYyIEM0Ljc1IDAuMzkzIDQuNzUgMC43MjIgNC43NSAxLjA2MiBDMy43NzIgMS4yMjEgMi43OTMgMS4zOCAxLjc4NSAxLjU0MyBDLTkuOTQ4IDMuNTc2IC0xNy44OTIgNy42NDIgLTI3LjI1IDE1LjA2MiBDLTI0LjE0MiA4LjA5NSAtMTguMTc5IDQuNjkzIC0xMS4zNjMgMS44MjQgQy03LjQ0OSAwLjQxMyAtNC4xNzMgLTAuMDU1IDAgMCBaICIgZmlsbD0iI0FDN0I3RSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzk2LjI1LDIxNC45Mzc1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQy0wLjc1OCA4LjkyMSAtNi45NTMgMTUuMzMxIC0xMyAyMSBDLTEzLjY2IDIwLjY3IC0xNC4zMiAyMC4zNCAtMTUgMjAgQy0xNC40MiAxOS4zMSAtMTMuODQgMTguNjIxIC0xMy4yNDIgMTcuOTEgQy04LjQ1MiAxMi4xNDcgLTMuOTk0IDYuMzQzIDAgMCBaICIgZmlsbD0iI0Y0RDVEMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzMwLDE3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjYxIDcuNjMxIC0yLjc5NiAxNC43MDIgLTUgMjIgQy01LjY2IDIyIC02LjMyIDIyIC03IDIyIEMtNiAxNSAtNSA4IC00IDEgQy0xIDAgLTEgMCAwIDAgWiAiIGZpbGw9IiNCMDdEODMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU1Myw0ODYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjgyNSAwLjE2NSAwLjgyNSAwLjE2NSA1IDEgQzQuNjcgMS42NiA0LjM0IDIuMzIgNCAzIEM4LjM0MiA0LjU1OSAxMi42MjMgNS41ODkgMTcuMTQ1IDYuNDM4IEMxNy40NTEgNi41MyAxNy40NTEgNi41MyAxOSA3IEMxOS4zMyA3LjY2IDE5LjY2IDguMzIgMjAgOSBDMTIuNDY2IDkuNzYgNy43OTkgOS4wMTUgMS41ODIgNC42MDUgQzAgMyAwIDMgMCAwIFogIiBmaWxsPSIjREVBQkFDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3NjAsMjgwKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQy0yLjg1IDYuNTQzIC03Ljg3MiAxMC44NzIgLTE0LjI1IDE0LjUgQy0xNC44NCAxNC44MzggLTE1LjQzIDE1LjE3NSAtMTYuMDM4IDE1LjUyMyBDLTE5LjMyNSAxNy4zMjIgLTIyLjI4MiAxOC40OTcgLTI2IDE5IEMtMjYgMTguMzQgLTI2IDE3LjY4IC0yNiAxNyBDLTI0Ljk2MSAxNi41MjcgLTIzLjkyMiAxNi4wNTQgLTIyLjg1MiAxNS41NjYgQy0xMy45NDQgMTEuMzg2IC02Ljg4OSA3LjE1NCAwIDAgWiAiIGZpbGw9IiNCMTcyN0EiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwNiwxNjkpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjYzNyA1LjA4NCAxMS4xNzkgMTEuMjQ0IDE2IDE4IEMxNS4wMSAxOC42NiAxNC4wMiAxOS4zMiAxMyAyMCBDOS4yOTYgMTUuNDEgNi44NzUgMTEuNjI1IDUgNiBDMi45MzggNC44NzUgMi45MzggNC44NzUgMSA0IEMwLjM3OSAxLjk0NSAwLjM3OSAxLjk0NSAwIDAgWiAiIGZpbGw9IiNFRUIyQjUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM5OSwxMzgpIi8+DQo8cGF0aCBkPSJNMCAwIEM4LjI3OSA2LjY4NyAxNC45MDUgMTMuOTkzIDE5IDI0IEMxOC42NyAyNC45OSAxOC4zNCAyNS45OCAxOCAyNyBDMTcuNDU1IDI2LjAzMyAxNi45MDkgMjUuMDY2IDE2LjM0OCAyNC4wNyBDMTIuMDM4IDE2LjU4IDcuNzI2IDEwLjA1MyAxLjY1MiAzLjg1NSBDMCAyIDAgMiAwIDAgWiAiIGZpbGw9IiNBNTc5ODAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg5Niw4NikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxIDkuOSAxIDE5LjggMSAzMCBDMS42NiAzMCAyLjMyIDMwIDMgMzAgQzMuNjg4IDMyLjgxMiAzLjY4OCAzMi44MTIgNCAzNiBDMi41NjIgMzcuODc1IDIuNTYyIDM3Ljg3NSAxIDM5IEMtMC4wNjQgMzQuNjgyIC0wLjEyOSAzMC40OTMgLTAuMDk4IDI2LjA3NCBDLTAuMDk2IDI1LjMyNyAtMC4wOTUgMjQuNTc5IC0wLjA5MyAyMy44MDkgQy0wLjA4OCAyMS40MzUgLTAuMDc1IDE5LjA2MSAtMC4wNjIgMTYuNjg4IEMtMC4wNTcgMTUuMDcyIC0wLjA1MyAxMy40NTcgLTAuMDQ5IDExLjg0MiBDLTAuMDM4IDcuODk0IC0wLjAyMSAzLjk0NyAwIDAgWiAiIGZpbGw9IiNGM0I1QjciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQxNiw0MDcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuNjYgMS4zMiAxLjMyIDIgMiBDMi45OSAxLjY3IDMuOTggMS4zNCA1IDEgQzUuMzMgMi45OCA1LjY2IDQuOTYgNiA3IEMxLjQ4NCA3LjA3NyAtMi41OTEgNy4xMDIgLTcgNiBDLTYgMyAtNiAzIC0yLjkzOCAxLjMxMiBDLTEuOTY4IDAuODc5IC0wLjk5OSAwLjQ0NiAwIDAgWiAiIGZpbGw9IiNFNEIyQjEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE3NiwyODApIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjMyIDAuNjYgMi42NCAxLjMyIDQgMiBDNCAyLjMzIDQgMi42NiA0IDMgQzEuNjkgMy4zMyAtMC42MiAzLjY2IC0zIDQgQy0xLjAyIDQuOTkgMC45NiA1Ljk4IDMgNyBDLTAuNDg2IDguMTYyIC0yLjI3MSA3LjQ5NyAtNS43MjcgNi41NDcgQy05LjQzOCA1LjY1NCAtMTMuMjAzIDUuMzM0IC0xNyA1IEMtMTcgNC42NyAtMTcgNC4zNCAtMTcgNCBDLTExLjIxNiAxLjk4OCAtNi4wOTggMS43NzkgMCAyIEMwIDEuMzQgMCAwLjY4IDAgMCBaICIgZmlsbD0iI0VBOUFBNiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTMyLDE5MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjMzIDEuNjUgLTAuNjYgMy4zIC0xIDUgQy02LjI4NSA2LjE0NSAtNi4yODUgNi4xNDUgLTkgNiBDLTExLjUgMy41NjIgLTExLjUgMy41NjIgLTEzIDEgQy00LjU3MSAtMS40MjkgLTQuNTcxIC0xLjQyOSAwIDAgWiAiIGZpbGw9IiNFMDk5QTMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg4MiwxODgpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjI1NCAwLjExMSAyLjUwOSAwLjIyMiAzLjgwMSAwLjMzNiBDNC43NTMgMC40MzEgNS43MDYgMC41MjcgNi42ODggMC42MjUgQzYuMzU4IDEuNjE1IDYuMDI3IDIuNjA1IDUuNjg4IDMuNjI1IEM0Ljk0IDMuNjEzIDQuMTkyIDMuNjAyIDMuNDIyIDMuNTkgQzIuNDM3IDMuNTgxIDEuNDUyIDMuNTcyIDAuNDM4IDMuNTYyIEMtMC41MzcgMy41NTEgLTEuNTEyIDMuNTM5IC0yLjUxNiAzLjUyNyBDLTUuMzEyIDMuNjI1IC01LjMxMiAzLjYyNSAtNy40MzggNC4xODggQy0xMC41OTYgNC45MjUgLTEzLjMwNiAzLjYwOCAtMTYuMzEyIDIuNjI1IEMtMTUuNzU2IDIuNTAxIC0xNS4xOTkgMi4zNzcgLTE0LjYyNSAyLjI1IEMtMTIuMzEyIDEuNjI1IC0xMi4zMTIgMS42MjUgLTEwLjEyNSAwLjU2MiBDLTYuNTM0IC0wLjYzNCAtMy43NTYgLTAuMzUxIDAgMCBaICIgZmlsbD0iI0Q3ODM4QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMjkzLjMxMjUsMTMyLjM3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzYuNDU0IDEuNDU4IDEyLjEyOSAzLjkwNSAxNy45MzggNyBDMTguNTg4IDcuMzQ0IDE5LjIzOCA3LjY4OCAxOS45MDggOC4wNDMgQzIyLjk5IDkuNzI0IDI1LjcxNSAxMS4zMDIgMjggMTQgQzIzLjE2NCAxMy4zNzggMTkuMzMxIDExLjMzNyAxNS4wNjIgOS4xMjUgQzE0LjM3MiA4Ljc3MyAxMy42ODIgOC40MjEgMTIuOTcxIDguMDU5IEMxMS42MTUgNy4zNjcgMTAuMjYyIDYuNjczIDguOTExIDUuOTc0IEM3LjE0MyA1LjA3MyA1LjM1MSA0LjIxOCAzLjU1OSAzLjM2NyBDMSAyIDEgMiAwIDAgWiAiIGZpbGw9IiNCMzgzODciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE3MSw2OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEM3Ljc0IDEzLjYzMyA3Ljc0IDEzLjYzMyA3IDIwIEM1LjY4IDIwLjMzIDQuMzYgMjAuNjYgMyAyMSBDMi4zNCAxOS42OCAxLjY4IDE4LjM2IDEgMTcgQzIuMzIgMTYuNjcgMy42NCAxNi4zNCA1IDE2IEM0LjYzOSAxNS4wOTYgNC4yNzggMTQuMTkzIDMuOTA2IDEzLjI2MiBDMy40NDIgMTIuMDgyIDIuOTc4IDEwLjkwMyAyLjUgOS42ODggQzIuMDM2IDguNTE2IDEuNTcyIDcuMzQ0IDEuMDk0IDYuMTM3IEMwIDMgMCAzIDAgMCBaICIgZmlsbD0iI0M2OTE5NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTI0LDI1OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0zLjA4IDIuMDUzIC02LjE0NiAzLjU2MSAtOS41IDUuMTI1IEMtMTAuNjQ1IDUuNjY0IC0xMS43ODkgNi4yMDMgLTEyLjk2OSA2Ljc1OCBDLTE2IDggLTE2IDggLTE5IDggQy0xOSA3LjAxIC0xOSA2LjAyIC0xOSA1IEMtMTguMzQgNSAtMTcuNjggNSAtMTcgNSBDLTE3IDQuMzQgLTE3IDMuNjggLTE3IDMgQy0xMS4xNzcgMS4wMzIgLTYuMTY2IC0wLjQwMiAwIDAgWiAiIGZpbGw9IiNFQ0M5QzciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDI1MCwyNTApIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuNjYgMC42NiAxLjMyIDEgMiBDMS45OSAyIDIuOTggMiA0IDIgQzQgMi42NiA0IDMuMzIgNCA0IEM0Ljk5IDQgNS45OCA0IDcgNCBDNyA0LjY2IDcgNS4zMiA3IDYgQzguMzIgNi42NiA5LjY0IDcuMzIgMTEgOCBDMTAuNjcgMTAuMzEgMTAuMzQgMTIuNjIgMTAgMTUgQzkuNjcgMTUgOS4zNCAxNSA5IDE1IEM5IDEyLjY5IDkgMTAuMzggOSA4IEM1LjcgNy4wMSAyLjQgNi4wMiAtMSA1IEMtMSA0LjM0IC0xIDMuNjggLTEgMyBDLTYuMjggMi42NyAtMTEuNTYgMi4zNCAtMTcgMiBDLTE3IDEuNjcgLTE3IDEuMzQgLTE3IDEgQy0xNC4xOTUgMC44MzUgLTE0LjE5NSAwLjgzNSAwIDAgWiAiIGZpbGw9IiNDODhBOEUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMyNywxNDEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuNjYgMC42NiAxLjMyIDEgMiBDMC4zNCAyIC0wLjMyIDIgLTEgMiBDLTEgMi42NiAtMSAzLjMyIC0xIDQgQy0yLjkzNyA0LjA1NCAtNC44NzUgNC4wOTMgLTYuODEyIDQuMTI1IEMtNy44OTEgNC4xNDggLTguOTcgNC4xNzEgLTEwLjA4MiA0LjE5NSBDLTEzIDQgLTEzIDQgLTE2IDIgQy0xNC4wODcgMS40NjcgLTEyLjE2OSAwLjk0OSAtMTAuMjUgMC40MzggQy05LjE4MyAwLjE0NyAtOC4xMTUgLTAuMTQzIC03LjAxNiAtMC40NDEgQy00LjE1NCAtMC45NzIgLTIuNjQ5IC0xLjEzMyAwIDAgWiAiIGZpbGw9IiNBRDU1NjQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDEyOSwyMDMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMSA0Ljk1IDEgOS45IDEgMTUgQy00LjI3MyAxOC4yMjMgLTQuMjczIDE4LjIyMyAtNiAxOSBDLTYuNjYgMTguNjcgLTcuMzIgMTguMzQgLTggMTggQy02LjAyIDE2LjY4IC00LjA0IDE1LjM2IC0yIDE0IEMtMy4zMiAxMy42NyAtNC42NCAxMy4zNCAtNiAxMyBDLTQuMzUgMTEuMzUgLTIuNyA5LjcgLTEgOCBDLTIuMzIgOC4zMyAtMy42NCA4LjY2IC01IDkgQy00LjY4IDguNzIyIC00LjY4IDguNzIyIC0zLjA2MiA3LjMxMiBDLTAuODAzIDQuNzc5IC0wLjM2OSAzLjMxNyAwIDAgWiAiIGZpbGw9IiNFNkMzQzQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM0NywxODEpIi8+DQo8cGF0aCBkPSJNMCAwIEM0LjE3NiAwLjY4NCA3Ljg4MSAyLjAxNCAxMS44MTIgMy41NjIgQzEyLjM5MyAzLjc5IDEyLjM5MyAzLjc5IDE1LjMzMiA0Ljk0MSBDMTYuMjEyIDUuMjkxIDE3LjA5MyA1LjY0IDE4IDYgQzE4IDYuNjYgMTggNy4zMiAxOCA4IEMxOC45NDkgOC4xMjQgMTkuODk4IDguMjQ4IDIwLjg3NSA4LjM3NSBDMjQgOSAyNCA5IDI2IDExIEMxOS45OTQgMTAuNTE5IDE1LjU0MSA5LjIwNyAxMC4xODggNi41IEMzLjE2OCAzLjA1NiAzLjE2OCAzLjA1NiAwIDIgQzAgMS4zNCAwIDAuNjggMCAwIFogIiBmaWxsPSIjQzI3MjdCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MjgsMTI3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zNzUgMC4wMTMgMC4zNzUgMC4wMTMgMi4yNzQgMC4wNzYgQzQuNjY5IDAuMTU4IDcuMDYzIDAuMjU1IDkuNDU3IDAuMzUyIEMxMS4wODEgMC40MSAxMi43MDYgMC40NjcgMTQuMzMgMC41MjMgQzE4LjMxIDAuNjY0IDIyLjI5IDAuODE3IDI2LjI3IDAuOTc3IEMyNi4yNyAxLjMwNyAyNi4yNyAxLjYzNyAyNi4yNyAxLjk3NyBDMjUuNzExIDIuMDAyIDI1LjE1MiAyLjAyNyAyNC41NzYgMi4wNTIgQzIxLjk5NSAyLjE3IDE5LjQxMyAyLjI5MiAxNi44MzIgMi40MTQgQzE1Ljk1NCAyLjQ1MyAxNS4wNzUgMi40OTMgMTQuMTcgMi41MzMgQzguNSAyLjgwNSAyLjkwNSAzLjI5NCAtMi43MyAzLjk3NyBDLTIuNCAzLjMxNyAtMi4wNyAyLjY1NyAtMS43MyAxLjk3NyBDLTQuNyAxLjk3NyAtNy42NyAxLjk3NyAtMTAuNzMgMS45NzcgQy03LjAwMyAtMC41MDggLTQuMjg5IC0wLjE5IDAgMCBaICIgZmlsbD0iI0M0NkI3NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODMzLjczMDQ2ODc1LDU0LjAyMzQzNzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4zMyA0LjYyIDEuNjYgOS4yNCAyIDE0IEM2LjEyMSAxNS4zNzQgMTAuMDk2IDE1LjUxNSAxNC4zMTIgMTQuMzc1IEMxNC44NjkgMTQuMjUxIDE1LjQyNiAxNC4xMjggMTYgMTQgQzE2LjY2IDE0LjY2IDE3LjMyIDE1LjMyIDE4IDE2IEMxMy43MTUgMTguMTQzIDkuNzExIDE4Ljc4IDUgMTggQzIuMjI0IDE2LjM0NiAwLjQ2MiAxNS4yNzUgLTAuNjU2IDEyLjE4OCBDLTEuMDY1IDkuNTg5IC0wLjg3MiA3LjM2IC0wLjU2MiA0Ljc1IEMtMC40NjEgMy44NTggLTAuMzU5IDIuOTY2IC0wLjI1NCAyLjA0NyBDLTAuMTcgMS4zNzEgLTAuMDg2IDAuNjk2IDAgMCBaICIgZmlsbD0iI0MxOEU5MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDQ1LDYzMCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC4zMyAxLjk4IDAuNjYgMyAxIEMyLjY3IDEuOTkgMi4zNCAyLjk4IDIgNCBDMS42NyA0LjE2NSAxLjY3IDQuMTY1IDAgNSBDMC4zMyA1LjY2IDAuNjYgNi4zMiAxIDcgQy00Ljg0NiA5LjYzNSAtOS41NDUgMTEuNTYxIC0xNiAxMSBDLTEzLjU2NiA5LjM3NyAtMTEuNjg3IDguMzgzIC05IDcuMzc1IEMtOC4zMTkgNy4xMTUgLTcuNjM5IDYuODU0IC02LjkzOCA2LjU4NiBDLTUgNiAtNSA2IC0yIDYgQy0xLjg1NiA1LjE5NiAtMS43MTEgNC4zOTEgLTEuNTYyIDMuNTYyIEMtMSAxIC0xIDEgMCAwIFogIiBmaWxsPSIjQzQ2QTc1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MjksNDQ0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC41MTYgMC4yNDggMS4wMzEgMC40OTUgMS41NjIgMC43NSBDMC4yNDIgMi40IC0xLjA3NyA0LjA1IC0yLjQzOCA1Ljc1IEMtMS43NzggNi4wOCAtMS4xMTcgNi40MSAtMC40MzggNi43NSBDLTMuNzM3IDcuMDggLTcuMDM4IDcuNDEgLTEwLjQzOCA3Ljc1IEMtOS40MzggMy43NSAtOS40MzggMy43NSAtNy45NDkgMi40NDkgQy0yLjk4MiAtMC4zMDYgLTIuOTgyIC0wLjMwNiAwIDAgWiAiIGZpbGw9IiNFODk5QTAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg2OC40Mzc1LDIwNC4yNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNjI1IC0wLjE4OCAyLjYyNSAtMC4xODggNSAwIEM1IDAuNjYgNSAxLjMyIDUgMiBDNS44NDMgMS45NzcgNi42ODYgMS45NTQgNy41NTUgMS45MyBDOC4xMDMgMS45MjEgOC4xMDMgMS45MjEgMTAuODc1IDEuODc1IEMxMS40MiAxLjg2MyAxMS40MiAxLjg2MyAxNC4xOCAxLjgwNSBDMTcgMiAxNyAyIDE5IDQgQzE2LjI1IDQuMjIyIDEzLjUwMSA0LjQyOCAxMC43NSA0LjYyNSBDOS45NzMgNC42ODkgOS4xOTUgNC43NTQgOC4zOTUgNC44MiBDMS4yNzYgNS4zMDcgMS4yNzYgNS4zMDcgLTIgMyBDLTEuMzQgMi4wMSAtMC42OCAxLjAyIDAgMCBaICIgZmlsbD0iI0I0NUQ2OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjAxLDEyMSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC42NiAxLjMyIDEuMzIgMiAyIEMwLjU5NCAzLjY1NSAtMC44MjUgNS4yOTkgLTIuMjUgNi45MzggQy0zLjAzOSA3Ljg1NCAtMy44MjggOC43NzEgLTQuNjQxIDkuNzE1IEMtNi45MTMgMTEuOTE1IC03LjkyMyAxMi42NjggLTExIDEzIEMtOS41MzIgNi41MTUgLTkuNTMyIDYuNTE1IC03IDQuMDYyIEMtNSAzIC01IDMgLTMgMyBDLTEuMzc1IDEuNSAtMS4zNzUgMS41IDAgMCBaICIgZmlsbD0iI0M4NkU3QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjEsODApIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjE3NSAwLjM0IDQuMDIzIDEuMDI1IDYuMjUgMy40MzggQzggNiA4IDYgOCA4IEM5LjMyIDguNjYgMTAuNjQgOS4zMiAxMiAxMCBDMTIgMTAuNjYgMTIgMTEuMzIgMTIgMTIgQzcuNzIxIDExLjUxMiA1Ljk0NCAxMC40MDQgMy4xODggNy4xMjUgQzIuNTgzIDYuNDI2IDEuOTc4IDUuNzI4IDEuMzU1IDUuMDA4IEMwIDMgMCAzIDAgMCBaICIgZmlsbD0iI0UxQjBCMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTYsMjc3KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzEuMTIxIDEuMDA0IDEuMjQyIDIuMDA4IDEuMzY3IDMuMDQzIEMyLjQyNiAxMS43MjIgMy42MSAyMC4zNjcgNSAyOSBDMyAyOCAzIDI4IDIuMTg0IDI1LjczNCBDLTIuNDI5IDcuMjg2IC0yLjQyOSA3LjI4NiAwIDAgWiAiIGZpbGw9IiNBODc3N0MiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM1MCwyMDUpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjcxOSAyLjQ3OSAzLjY1MiAzLjgzNSA1IDggQzYuNjI5IDExLjA3NSA4LjQ5MyAxNC4wMTggMTAuMzQyIDE2Ljk2NSBDMTMuMDg1IDIxLjUzNSAxMy4wODUgMjEuNTM1IDEyLjU5OSAyNC4yMDMgQzEyLjQwMSAyNC43OTYgMTIuMjA0IDI1LjM4OSAxMiAyNiBDMTAuMzc0IDIzLjA4NCA4Ljc0OSAyMC4xNjcgNy4xMjUgMTcuMjUgQzYuNjY1IDE2LjQyNSA2LjIwNSAxNS42IDUuNzMgMTQuNzUgQzUuMjg2IDEzLjk1MSA0Ljg0MSAxMy4xNTIgNC4zODMgMTIuMzI4IEMzLjk3NCAxMS41OTUgMy41NjYgMTAuODYyIDMuMTQ1IDEwLjEwNiBDMi43NjcgOS40MTEgMi4zODkgOC43MTYgMiA4IEMxLjgxIDcuNjY3IDEuODEgNy42NjcgMC44NTEgNS45NzkgQzAgNCAwIDQgMCAwIFogIiBmaWxsPSIjQjc4ODhFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNywxODcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMSAxLjY1IDEgMy4zIDEgNSBDMS42NiA1IDIuMzIgNSAzIDUgQzMuMzMgNC4zNCAzLjY2IDMuNjggNCAzIEM0LjA4MyA3LjgzMyAzLjk1MyAxMi4yMzcgMyAxNyBDMi4wMSAxNy4zMyAxLjAyIDE3LjY2IDAgMTggQzAgMTIuMDYgMCA2LjEyIDAgMCBaICIgZmlsbD0iI0VFOUNBNyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTEsMjM0KSIvPg0KPHBhdGggZD0iTTAgMCBDLTMuNjQgNC4wODEgLTYuOCA2LjI2NyAtMTIgOCBDLTE1LjQzOCA4LjE4OCAtMTUuNDM4IDguMTg4IC0xOCA4IEMtMTUuMzA5IDQuNjc2IC0xMS44NjYgMy42MTcgLTggMiBDLTcuMzQgMS4zNCAtNi42OCAwLjY4IC02IDAgQy0yLjQ0NCAtMS4yMjIgLTIuNDQ0IC0xLjIyMiAwIDAgWiAiIGZpbGw9IiNGNEE3QjIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg5OSwxOTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMxMy42MzMgMC43NzkgMTMuNjMzIDAuNzc5IDIwIDMgQzIwIDMuNjYgMjAgNC4zMiAyMCA1IEMxNy45MTYgNC44NTggMTUuODMzIDQuNzEyIDEzLjc1IDQuNTYyIEMxMi41OSA0LjQ4MSAxMS40MyA0LjQgMTAuMjM0IDQuMzE2IEM1LjU5MiAzLjg2MiAzLjEyNiAzLjU5NSAwIDAgWiAiIGZpbGw9IiNCNDVCNjgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExMSwxOTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMy4zNDYgMy4zNDYgLTcuOTg4IDMuNjgzIC0xMi41IDQuNzUgQy0xMi45ODggNC44NzMgLTEyLjk4OCA0Ljg3MyAtMTUuNDU3IDUuNDk2IEMtMTYuMzg5IDUuNzE5IC0xNy4zMjEgNS45NDIgLTE4LjI4MSA2LjE3MiBDLTE4LjcxIDYuMjc1IC0xOC43MSA2LjI3NSAtMjAuODc3IDYuOCBDLTIxLjIyNyA2LjgzMyAtMjEuMjI3IDYuODMzIC0yMyA3IEMtMjMuNjYgNi4zNCAtMjQuMzIgNS42OCAtMjUgNSBDLTIyLjMzNyA0LjE1MyAtMTkuNjcxIDMuMzIyIC0xNyAyLjUgQy0xNi4yNTYgMi4yNjIgLTE1LjUxMiAyLjAyMyAtMTQuNzQ2IDEuNzc3IEMtOS42NDUgMC4yMjUgLTUuMzMgLTAuMjQyIDAgMCBaICIgZmlsbD0iI0JFODQ4QSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODI5LDQ1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42ODggMS41NjIgMC42ODggMS41NjIgMSA0IEMwLjMwNiA1LjY1MSAtMC4zOTYgNy4zIC0xLjE2NCA4LjkxOCBDLTIuNzE3IDEyLjc4NSAtMy4zIDE2LjkwNyAtNCAyMSBDLTQuMzMgMTkuNjggLTQuNjYgMTguMzYgLTUgMTcgQy02LjMyIDE3LjMzIC03LjY0IDE3LjY2IC05IDE4IEMtNy4zNSAxNC43IC01LjcgMTEuNCAtNCA4IEMtMy4zNCA4IC0yLjY4IDggLTIgOCBDLTEuOTI4IDcuNTI2IC0xLjkyOCA3LjUyNiAtMS41NjIgNS4xMjUgQy0xIDIgLTEgMiAwIDAgWiAiIGZpbGw9IiNFRUE5QUMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU0OSwzMTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjkzOCAwLjM3NSAyLjkzOCAwLjM3NSA2IDEgQzcuMzgxIDMuNzYzIDcuMTkxIDUuOTQ3IDcgOSBDNi4zNCA5LjY2IDUuNjggMTAuMzIgNSAxMSBDNC42NyAxMC4wMSA0LjM0IDkuMDIgNCA4IEMzLjAxIDggMi4wMiA4IDEgOCBDMC42NyA1LjM2IDAuMzQgMi43MiAwIDAgWiAiIGZpbGw9IiNEMDhDOTQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkxNSwxMTQpIi8+DQo8cGF0aCBkPSJNMCAwIEM3LjgyMSAyLjA1OCAxNC45MzEgNi43NCAyMSAxMiBDMjAuNjcgMTIuOTkgMjAuMzQgMTMuOTggMjAgMTUgQzE5LjQ2NiAxNC41NjQgMTguOTMzIDE0LjEyOSAxOC4zODMgMTMuNjggQzEzLjQ1NyA5Ljc0MiA4LjQ2NCA2LjM1NyAyLjk2OSAzLjI2MiBDMSAyIDEgMiAwIDAgWiAiIGZpbGw9IiNCOTg1OEMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg3NSw3MykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjAwMSAwLjQyMyAxLjAwMSAwLjQyMyAxLjAwOCAyLjU2MiBDMS4yNTEgOS42ODQgMS44NzMgMTMuODU4IDYuNjMzIDE5LjIxMSBDOC43OTYgMjIuMDQyIDguODU0IDI0LjUwMiA5IDI4IEM2LjYxMiAyNS42MTIgNS41OTQgMjMuMjA3IDQuMTk1IDIwLjE2OCBDMyAxOCAzIDE4IDAuODUyIDE1LjY2NCBDLTEuNTY0IDEyLjE4OCAtMS4yNTIgMTAuMzMxIC0wLjc1IDYuMTg4IEMtMC42MjEgNS4wMjYgLTAuNDkyIDMuODY1IC0wLjM1OSAyLjY2OCBDLTAuMjQxIDEuNzg4IC0wLjEyMiAwLjkwNyAwIDAgWiAiIGZpbGw9IiNCMDVENjQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQzNyw0NzQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAgMS45OCAwIDMgMCBDMy4zMyAxLjY1IDMuNjYgMy4zIDQgNSBDMy4zNCA1IDIuNjggNSAyIDUgQzEuMzQgNi42NSAwLjY4IDguMyAwIDEwIEMtMS42NSA5LjY3IC0zLjMgOS4zNCAtNSA5IEMtNS4zMyA4LjAxIC01LjY2IDcuMDIgLTYgNiBDLTUuMzgxIDUuOTM4IC00Ljc2MyA1Ljg3NiAtNC4xMjUgNS44MTIgQy0yIDUgLTIgNSAtMC43NSAyLjQzOCBDLTAuNTAzIDEuNjMzIC0wLjI1NSAwLjgyOSAwIDAgWiAiIGZpbGw9IiNDMTgwOEQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwMiwyNzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjg5NSAyLjk3IDEuMDMzIDUuMjU2IDAuNjYgOC4zMjggQzAuNTY3IDkuMTI3IDAuNDczIDkuOTI3IDAuMzc3IDEwLjc1IEMwLjI3MyAxMS41NzUgMC4xNjkgMTIuNCAwLjA2MiAxMy4yNSBDMC4wMTMgMTMuNjcgMC4wMTMgMTMuNjcgLTAuMjQgMTUuNzk3IEMtMC40ODcgMTcuODY1IC0wLjc0MyAxOS45MzMgLTEgMjIgQy0xLjY2IDIxLjY3IC0yLjMyIDIxLjM0IC0zIDIxIEMtMy4wODEgMTguMjQ5IC0zLjE0MSAxNS41MDEgLTMuMTg4IDEyLjc1IEMtMy4yMTMgMTEuOTczIC0zLjIzOCAxMS4xOTUgLTMuMjY0IDEwLjM5NSBDLTMuMzM4IDQuNTcgLTMuMzM4IDQuNTcgLTEuNDg4IDEuNDUzIEMtMC45OTcgMC45NzQgLTAuNTA2IDAuNDk0IDAgMCBaICIgZmlsbD0iI0UyOTI5RiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTIzLDIzMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNDU1IDMuNjgzIDIuMjk3IDYuNDkzIDIuMjUgMTAuNzUgQzIuMjU4IDExLjQ0MSAyLjI2NSAxMi4xMzIgMi4yNzMgMTIuODQ0IEMyLjI1NiAxNy41NzkgMS40ODMgMjEuNTAzIDAgMjYgQy0wLjMzIDI2IC0wLjY2IDI2IC0xIDI2IEMtMC42NyAxNy40MiAtMC4zNCA4Ljg0IDAgMCBaICIgZmlsbD0iI0FBNkQ3NSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTE4LDEyNCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy01Ljg0NCAwLjU2MiAtMTEuNjkyIDEuMDc3IC0xNy41NjIgMS4yNSBDLTE4LjM0OCAxLjI3NiAtMTkuMTMzIDEuMzAyIC0xOS45NDEgMS4zMjggQy0yMi41MjkgMC45MTYgLTIzLjI1OCAtMC4xMiAtMjUgLTIgQy0yMi4wNjMgLTIuMTk1IC0xOS4xMjYgLTIuMzgxIC0xNi4xODggLTIuNTYyIEMtMTUuMzU0IC0yLjYxOSAtMTQuNTIxIC0yLjY3NSAtMTMuNjYyIC0yLjczMiBDLTEyLjg2IC0yLjc4MSAtMTIuMDU3IC0yLjgyOSAtMTEuMjMgLTIuODc5IEMtMTAuNDkyIC0yLjkyNiAtOS43NTQgLTIuOTczIC04Ljk5MyAtMy4wMjIgQy01LjYwOCAtMi45ODUgLTIuOTQzIC0xLjUyMiAwIDAgWiAiIGZpbGw9IiNFOTlCQTAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMyMiwxNDIpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMi43MTYgMi43MTYgLTUuNzY0IDMuMjQgLTkuMzc1IDQuMTg4IEMtOS43MTEgNC4yODMgLTkuNzExIDQuMjgzIC0xMS40MTQgNC43NjQgQy0xNC45MDEgNS42OTQgLTE3LjU3NiA2LjM3OCAtMjEgNSBDLTE0Ljg3NiAtMC4zODkgLTcuNzE4IC0wLjI4IDAgMCBaICIgZmlsbD0iI0JCNjU3MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTE2LDUzKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjk5IDAgMS45OCAwIDMgQy0zLjIwOCA1LjM4MyAtNi4wNjQgNi40MzggLTEwIDcgQy05Ljc1IDQuNjI1IC05Ljc1IDQuNjI1IC05IDIgQy02LjA5NiAtMC4xNzggLTMuNTQ5IC0wLjE5NyAwIDAgWiAiIGZpbGw9IiNGNkQxQ0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc5MiwyMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAgMS45OCAwIDMgMCBDMS41MjIgMy41MzQgLTAuNDQxIDUuNTU3IC0zLjMxMiA4LjA2MiBDLTMuNjkyIDguMzk4IC0zLjY5MiA4LjM5OCAtNS42MTMgMTAuMDk4IEMtNy45OTUgMTEuOTk2IC0xMC4yODcgMTMuNjE0IC0xMyAxNSBDLTEzLjY2IDE0LjY3IC0xNC4zMiAxNC4zNCAtMTUgMTQgQy0xNC4wODUgMTMuMjQxIC0xMy4xNyAxMi40ODEgLTEyLjIyNyAxMS42OTkgQy0xMS4wMjYgMTAuNjk2IC05LjgyNSA5LjY5MiAtOC42MjUgOC42ODggQy04LjMyMyA4LjQzOCAtOC4zMjMgOC40MzggLTYuNzk3IDcuMTc0IEMtNi4yMTcgNi42ODcgLTUuNjM3IDYuMjAxIC01LjAzOSA1LjY5OSBDLTQuNTA1IDUuMjU0IC0zLjk3MSA0LjgwOSAtMy40MiA0LjM1IEMtMiAzIC0yIDMgMCAwIFogIiBmaWxsPSIjRjlCOEMwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MTAsMTcyKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjY2IDAgMS4zMiAwIDIgQy0zLjA3NyAzLjIwNSAtNi4xNjIgNC4zODYgLTkuMjUgNS41NjIgQy0xMC4xMjMgNS45MDUgLTEwLjk5NSA2LjI0NyAtMTEuODk1IDYuNiBDLTEyLjMxNyA2Ljc1OSAtMTIuMzE3IDYuNzU5IC0xNC40NTMgNy41NjYgQy0xNS4yMjggNy44NjUgLTE2LjAwMyA4LjE2MyAtMTYuODAyIDguNDcxIEMtMTkuMjYgOS4wNjIgLTIwLjYzNSA4LjgxMyAtMjMgOCBDLTUuNzk4IDAgLTUuNzk4IDAgMCAwIFogIiBmaWxsPSIjQjI3QjgxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MTgsNzApIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4zNCAxLjg3NCAxLjY3MSAzLjc0OSAyIDUuNjI1IEMyLjE4NiA2LjY2OSAyLjM3MSA3LjcxMyAyLjU2MiA4Ljc4OSBDMi45ODcgMTEuOTA2IDMuMDc1IDE0Ljg1OSAzIDE4IEMyLjAxIDE4IDEuMDIgMTggMCAxOCBDLTAuMzkgMTUuNTY0IC0wLjc2MiAxMy4xMjcgLTEuMTI1IDEwLjY4OCBDLTEuMTgxIDEwLjM0MiAtMS4xODEgMTAuMzQyIC0xLjQ2NSA4LjU5NiBDLTIuMjI3IDMuMzQgLTIuMjI3IDMuMzQgMCAwIFogIiBmaWxsPSIjRUVBRUIyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NzQsMzk2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC45OSAwLjMzIDEuOTggMC42NiAzIDEgQzYuMTg0IDEuMjI2IDkuMzYyIDEuMzkzIDEyLjU1MSAxLjUxOCBDMTYuMTg5IDEuNzA4IDE3Ljg5NiAxLjkzMSAyMSA0IEMxNi45ODYgNSAxMy40OTEgNS4wMDQgOS4zNzUgNC42ODggQzguMjQ4IDQuNjA5IDcuMTIyIDQuNTMgNS45NjEgNC40NDkgQzMgNCAzIDQgMCAyIEMwIDEuMzQgMCAwLjY4IDAgMCBaICIgZmlsbD0iI0JGOUI5QyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTQ0LDMwNikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMyLjI5OSA0LjMzMSAzLjM0NCA4LjUxNSA0IDEzIEMzLjAxIDExLjY4IDIuMDIgMTAuMzYgMSA5IEMwLjM0IDEwLjk4IC0wLjMyIDEyLjk2IC0xIDE1IEMtMy4yMDkgMTEuNjg2IC0zLjIyNSAxMC42NTUgLTMuMTI1IDYuODEyIEMtMy4xMDcgNS45MTEgLTMuMDg5IDUuMDEgLTMuMDcgNC4wODIgQy0zLjA0NyAzLjM5NSAtMy4wMjQgMi43MDggLTMgMiBDLTIuMzQgMiAtMS42OCAyIC0xIDIgQy0wLjY3IDEuMzQgLTAuMzQgMC42OCAwIDAgWiAiIGZpbGw9IiNFQkJDQkIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc0OSwyNTQpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjkzIDAuMzMgMTMuODYgMC42NiAyMSAxIEMyMSAxLjY2IDIxIDIuMzIgMjEgMyBDMTMuNTQ5IDQuMDQ4IDcuMjg5IDMuOTEzIDAgMiBDMCAxLjM0IDAgMC42OCAwIDAgWiAiIGZpbGw9IiNCNzkxOTMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgwOSwzMDgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuNjYgMC42NiAxLjMyIDEgMiBDMS42NiAyIDIuMzIgMiAzIDIgQzMuMDYxIDIuNjg3IDMuMTIxIDMuMzc0IDMuMTg0IDQuMDgyIEMzLjI2NyA0Ljk4MyAzLjM1MSA1Ljg4NCAzLjQzOCA2LjgxMiBDMy41MTkgNy43MDYgMy42IDguNTk5IDMuNjg0IDkuNTIgQzQgMTIgNCAxMiA1IDE1IEM0LjM0IDE1IDMuNjggMTUgMyAxNSBDMi4wMSAxMi4zNiAxLjAyIDkuNzIgMCA3IEMtMC42NiA3LjY2IC0xLjMyIDguMzIgLTIgOSBDLTIgOC4wMSAtMiA3LjAyIC0yIDYgQy0yLjY2IDUuNjcgLTMuMzIgNS4zNCAtNCA1IEMtMi42OCAzLjM1IC0xLjM2IDEuNyAwIDAgWiAiIGZpbGw9IiNBRDU5NjgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkwMSwyNTMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjU3OCAwLjIyNyAxLjE1NSAwLjQ1NCAxLjc1IDAuNjg4IEMxLjQyIDIuMDA3IDEuMDkgMy4zMjcgMC43NSA0LjY4OCBDLTAuNTcgNC42ODggLTEuODkgNC42ODggLTMuMjUgNC42ODggQy0zLjkxIDYuMzM4IC00LjU3IDcuOTg4IC01LjI1IDkuNjg4IEMtNi45IDkuMzU3IC04LjU1IDkuMDI4IC0xMC4yNSA4LjY4OCBDLTguOTMgOC4zNTcgLTcuNjEgOC4wMjggLTYuMjUgNy42ODggQy02LjMzMiA2LjkyNCAtNi40MTUgNi4xNjEgLTYuNSA1LjM3NSBDLTYuMjUgMi42ODggLTYuMjUgMi42ODggLTQuNSAwLjgxMiBDLTIuMjUgLTAuMzEyIC0yLjI1IC0wLjMxMiAwIDAgWiAiIGZpbGw9IiNFOUIxQjEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExMC4yNSwyMjcuMzEyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzMuMyAwIDYuNiAwIDEwIDAgQzEwLjMzIDEuMzIgMTAuNjYgMi42NCAxMSA0IEMxMS42NzUgMy44NDQgMTIuMzUxIDMuNjg4IDEzLjA0NyAzLjUyNyBDMTMuOTM5IDMuMzMzIDE0LjgzMSAzLjEzOCAxNS43NSAyLjkzOCBDMTYuMTkxIDIuODM5IDE2LjE5MSAyLjgzOSAxOC40MjIgMi4zNCBDMjAuOTg3IDIuMDAyIDIyLjU3MSAyLjE4OCAyNSAzIEMyMS44OTggNS43NDEgMTkuOTk1IDYuMzczIDE1Ljg3NSA2LjI1IEMxNS4wMDYgNi4yMzUgMTQuMTM3IDYuMjE5IDEzLjI0MiA2LjIwMyBDMTEgNiAxMSA2IDkgNSBDOSAzLjY4IDkgMi4zNiA5IDEgQzYuMDMgMSAzLjA2IDEgMCAxIEMwIDAuNjcgMCAwLjM0IDAgMCBaICIgZmlsbD0iI0E2NTg2MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODQ3LDIwOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC45OSAwIDEuOTggMCAzIEMtMi40MzUgNC42NjIgLTQuODExIDYuMTI5IC03LjM3NSA3LjU2MiBDLTguNzU5IDguMzUzIC0xMC4xNDIgOS4xNDYgLTExLjUyMyA5Ljk0MSBDLTEyLjE0MSAxMC4yODkgLTEyLjc1OSAxMC42MzYgLTEzLjM5NiAxMC45OTQgQy0xNSAxMiAtMTUgMTIgLTE3IDE0IEMtMTcuOTkgMTMuNjcgLTE4Ljk4IDEzLjM0IC0yMCAxMyBDLTEzLjU2OCA4LjE1NSAtNy4xNzEgMy42ODMgMCAwIFogIiBmaWxsPSIjQTc3NjdFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMDEsNzEpIi8+DQo8cGF0aCBkPSJNMCAwIEM2LjYgMCAxMy4yIDAgMjAgMCBDMjAuMzMgMC45OSAyMC42NiAxLjk4IDIxIDMgQzIxLjk5IDMuMzMgMjIuOTggMy42NiAyNCA0IEMxNS45NTUgMy4yOTYgNy45ODYgMi4xODUgMCAxIEMwIDAuNjcgMCAwLjM0IDAgMCBaICIgZmlsbD0iI0JFOEQ5MiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTQ2LDY1KSIvPg0KPHBhdGggZD0iTTAgMCBDMC42NiAwLjMzIDEuMzIgMC42NiAyIDEgQzEuMTQzIDEuODQ2IDAuMjg2IDIuNjkxIC0wLjU5OCAzLjU2MiBDLTYuNjE5IDkuNTI3IC0xMi41NzggMTUuNDc0IC0xOCAyMiBDLTE4IDE4LjAzNyAtMTYuNzI3IDE3LjI0NCAtMTQuMDYyIDE0LjM3NSBDLTEzLjY1NiAxMy45MzcgLTEzLjY1NiAxMy45MzcgLTExLjYwMiAxMS43MTkgQy03LjggNy43NDYgLTMuOTMgMy44NDYgMCAwIFogIiBmaWxsPSIjQTU2QTZDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzODEsNTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS43MTIgOC41ODggLTAuMzg4IDE1LjkwOCAtMyAyNCBDLTMuNjYgMjQgLTQuMzIgMjQgLTUgMjQgQy0zLjQyOSAxNS45NzkgLTEuNzI3IDcuOTg5IDAgMCBaICIgZmlsbD0iI0EwNzE3NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTU1LDE2MSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0zLjY3IDMuODAxIC03LjE5MSA2Ljc2NyAtMTIgOSBDLTEyLjMzIDcuNjggLTEyLjY2IDYuMzYgLTEzIDUgQy0zLjM5OCAtMS42OTkgLTMuMzk4IC0xLjY5OSAwIDAgWiAiIGZpbGw9IiNEQThGOTgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgwNSw3MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjg1NyAwLjk5MSAwLjcxNCAxLjk4MyAwLjU2NiAzLjAwNCBDLTAuMDAxIDYuOTc5IC0wLjUzNSAxMC45NTcgLTEuMDYyIDE0LjkzOCBDLTEuMTUzIDE1LjYyMSAtMS4yNDQgMTYuMzA1IC0xLjMzOCAxNy4wMSBDLTEuNTU5IDE4LjY3MyAtMS43NzkgMjAuMzM3IC0yIDIyIEMtMi4zMyAyMiAtMi42NiAyMiAtMyAyMiBDLTQuNzU5IDEzLjIwNiAtNC41NjMgNy42NiAwIDAgWiAiIGZpbGw9IiNGM0I3QjYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUyMCw1NzIpIi8+DQo8cGF0aCBkPSJNMCAwIEMzLjcwOSAyLjcyOCA0LjI1NCA2Ljc1OCA1LjI1IDExIEM1LjQzNiAxMS43MjQgNS42MjEgMTIuNDQ5IDUuODEyIDEzLjE5NSBDNy4xMzEgMTguNjA4IDcuMTMxIDE4LjYwOCA2IDIyIEMwIDcuNzg2IDAgNy43ODYgMCAwIFogIiBmaWxsPSIjQTE1MjU5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDIsMjE4KSIvPg0KPHBhdGggZD0iTTAgMCBDMS4wNjIgMy4yNTIgMC44ODQgNS4zMjggMC4wNjIgOC42MjUgQy0xLjU4NiAxNi4xODkgLTEuMzIgMjMuNDA5IDAgMzEgQy0wLjQ3NCAzMC41MDUgLTAuOTQ5IDMwLjAxIC0xLjQzOCAyOS41IEMtMyAyOCAtMyAyOCAtNCAyOCBDLTMuNjExIDE4LjMxMiAtMi41MjIgOS40MDQgMCAwIFogIiBmaWxsPSIjRUFBNkE3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MjQsMTgyKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzEuMTcgMS41NjIgMS4zMzYgMy4xMjUgMS41IDQuNjg4IEMxLjU5MyA1LjU1OCAxLjY4NiA2LjQyOCAxLjc4MSA3LjMyNCBDMS45OTIgOS44OTcgMi4wMzcgMTIuNDIgMiAxNSBDMi42NiAxNSAzLjMyIDE1IDQgMTUgQzQuNjg4IDE2LjgxMiA0LjY4OCAxNi44MTIgNSAxOSBDMy41NjIgMjAuNzUgMy41NjIgMjAuNzUgMiAyMiBDMiAyMS4wMSAyIDIwLjAyIDIgMTkgQzEuMzQgMTkuMzMgMC42OCAxOS42NiAwIDIwIEMwIDE4LjAyIDAgMTYuMDQgMCAxNCBDLTAuMzMgMTQgLTAuNjYgMTQgLTEgMTQgQy0wLjY3IDkuMzggLTAuMzQgNC43NiAwIDAgWiAiIGZpbGw9IiNFMEJDQkIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDMzNSwxNDkpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMC42NyA2LjkzIDAuMzQgMTMuODYgMCAyMSBDLTAuNjYgMjEuMzMgLTEuMzIgMjEuNjYgLTIgMjIgQy0yLjA1NCAxOS4yNzEgLTIuMDk0IDE2LjU0MiAtMi4xMjUgMTMuODEyIEMtMi4xNDIgMTMuMDQ0IC0yLjE1OSAxMi4yNzUgLTIuMTc2IDExLjQ4MiBDLTIuMjEzIDcuMTg1IC0xLjk5NiAzLjkyMSAwIDAgWiAiIGZpbGw9IiNGMEEyQUIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ5LDExOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjI1IDYuNjI1IDAuMjUgNi42MjUgLTIgMTAgQy0yLjMzIDkuMDEgLTIuNjYgOC4wMiAtMyA3IEMtMy41OTIgNy4xNDQgLTQuMTgzIDcuMjg5IC00Ljc5MyA3LjQzOCBDLTguOTI1IDguNDA4IC0xMi43MjMgOS4yNzYgLTE3IDkgQy0xNi42NyA4LjM0IC0xNi4zNCA3LjY4IC0xNiA3IEMtMTIuNDI3IDYuMTc4IC04LjgzNyA1LjU4NyAtNS4yMjMgNC45NzcgQy0yIDQgLTIgNCAtMC41NTkgMS44OTggQy0wLjM3NCAxLjI3MiAtMC4xOSAwLjY0NSAwIDAgWiAiIGZpbGw9IiNEMTc0N0UiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUyNyw0NzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAuMTAzIDEuOTggMC4yMDYgMyAwLjMxMiBDMy42NiAxLjMwMyA0LjMyIDIuMjkzIDUgMy4zMTIgQzQuMTE4IDMuMDQ4IDMuMjM3IDIuNzg0IDIuMzI4IDIuNTEyIEMtMSAyLjMxMiAtMSAyLjMxMiAtMy43MDMgNC4zMzIgQy00LjU0NCA1LjI1NCAtNS4zODQgNi4xNzUgLTYuMjUgNy4xMjUgQy03LjEwMSA4LjAzOSAtNy45NTIgOC45NTMgLTguODI4IDkuODk1IEMtOS4xODYgMTAuMjkzIC05LjE4NiAxMC4yOTMgLTExIDEyLjMxMiBDLTExLjY2IDEyLjk3MyAtMTIuMzIgMTMuNjMyIC0xMyAxNC4zMTIgQy0xMi40MTEgMTAuNzE0IC0xMS4wMDEgOC44NTQgLTguNTYyIDYuMTg4IEMtNy45NDUgNS41MDQgLTcuMzI4IDQuODIxIC02LjY5MSA0LjExNyBDLTMuMTM5IDAuMzI3IC0zLjEzOSAwLjMyNyAwIDAgWiAiIGZpbGw9IiM5RTRENTUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU0Nyw0MDYuNjg3NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxIDEuOTggMSAzLjk2IDEgNiBDMS42NiA2IDIuMzIgNiAzIDYgQzMuMzMgNC42OCAzLjY2IDMuMzYgNCAyIEM0LjMzIDIgNC42NiAyIDUgMiBDNSAzLjY1IDUgNS4zIDUgNyBDMS42MTYgOC4wNjQgMC40MiA4LjIxNCAtMi44MTIgNi41NjIgQy0zLjUzNCA2LjA0NyAtNC4yNTYgNS41MzEgLTUgNSBDLTUuMzMgNS42NiAtNS42NiA2LjMyIC02IDcgQy02IDUuNjggLTYgNC4zNiAtNiAzIEMtNC4wMiAyLjY3IC0yLjA0IDIuMzQgMCAyIEMwIDEuMzQgMCAwLjY4IDAgMCBaICIgZmlsbD0iI0MxODY5MSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzcsMjczKSIvPg0KPHBhdGggZD0iTTAgMCBDMy4zNTMgMS4xMTggMy41ODMgMS40ODQgNS4yNjIgNC4zNzkgQzUuNDYgNC43MTYgNS40NiA0LjcxNiA2LjQ2MyA2LjQyIEM2Ljg2NyA3LjEyNyA3LjI3MSA3LjgzNCA3LjY4OCA4LjU2MiBDOC4xMDMgOS4yNzMgOC41MTkgOS45ODQgOC45NDcgMTAuNzE3IEM5Ljk3MyAxMi40NzMgMTAuOTg3IDE0LjIzNiAxMiAxNiBDMTEuMzQgMTYuOTkgMTAuNjggMTcuOTggMTAgMTkgQzguMzI2IDE2LjIxMyA2LjY2MiAxMy40MTkgNSAxMC42MjUgQzQuNzYyIDEwLjIyOCA0Ljc2MiAxMC4yMjggMy41NTUgOC4yMTkgQzMuMzI5IDcuODM4IDMuMzI5IDcuODM4IDIuMTg4IDUuOTE0IEMxLjc2OSA1LjIxMiAxLjM1IDQuNTExIDAuOTE4IDMuNzg4IEMwIDIgMCAyIDAgMCBaICIgZmlsbD0iI0FBODM4NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzY3LDI2OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNjQgMCA1LjI4IDAgOCAwIEM4LjYyNSAyLjgxMiA4LjYyNSAyLjgxMiA5IDYgQzcgOSA3IDkgNSAxMCBDNC43MzIgOS4wOTMgNC40NjQgOC4xODUgNC4xODggNy4yNSBDMy4xMDQgNC4yODUgMi4wMTYgMi4zODMgMCAwIFogIiBmaWxsPSIjRDQ5MTk2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NzIsMjMwKSIvPg0KPHBhdGggZD0iTTAgMCBDNS40NDYgMi4xMzkgOC4zNTggNi45ODEgMTEgMTIgQzExIDEyLjk5IDExIDEzLjk4IDExIDE1IEM5LjUyOSAxMy42MzggOC4wNzQgMTIuMjYgNi42MjUgMTAuODc1IEM1LjgxMyAxMC4xMDkgNS4wMDEgOS4zNDQgNC4xNjQgOC41NTUgQzEuODEgNS43NzYgMC45MjIgMy40OTUgMCAwIFogIiBmaWxsPSIjRjVEREQ5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MzYsMTgxKSIvPg0KPHBhdGggZD0iTTAgMCBDMi4yNSAwLjE4OCAyLjI1IDAuMTg4IDUgMSBDNS41ODggMS43NzMgNi4xNzYgMi41NDcgNi43ODEgMy4zNDQgQzkuMzUyIDYuNDIxIDExLjYzNyA3LjYyNCAxNS4yNSA5LjMxMiBDMTYuMzI4IDkuODI0IDE3LjQwNSAxMC4zMzYgMTguNTE2IDEwLjg2MyBDMTkuMzM1IDExLjIzOCAyMC4xNTUgMTEuNjE0IDIxIDEyIEMyMSAxMi4zMyAyMSAxMi42NiAyMSAxMyBDMTEuOTg5IDEyLjI3OSA2LjI5MiA3LjA4NSAwIDEgQzAgMC42NyAwIDAuMzQgMCAwIFogIiBmaWxsPSIjQjI4RThFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMDcsMjkxKSIvPg0KPHBhdGggZD0iTTAgMCBDMS43NDMgMi4yOTcgMy4zOTkgNC41OTkgNSA3IEM1LjY2IDUuNjggNi4zMiA0LjM2IDcgMyBDNy42NiAzLjMzIDguMzIgMy42NiA5IDQgQzkgNC42NiA5IDUuMzIgOSA2IEM5LjY2IDYuMzMgMTAuMzIgNi42NiAxMSA3IEM4LjY4NyA5LjA2MiA4LjY4NyA5LjA2MiA2IDExIEMyLjUyOCA5Ljg0MyAxLjg2OCA5LjA1NyAwIDYgQy0wLjc1IDMuMzEyIC0wLjc1IDMuMzEyIC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNENEExQTkiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ3LDI3MykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC4zMyAxLjMyIDAuNjYgMiAxIEMtMy43ODEgNi4zMzEgLTkuNTkxIDExLjQzNSAtMTYgMTYgQy0xNiAxNS4wMSAtMTYgMTQuMDIgLTE2IDEzIEMtMTMuOTQgMTEuMDIyIC0xMS45MDEgOS4yMjcgLTkuNjg4IDcuNDM4IEMtOS4zOSA3LjE5IC05LjM5IDcuMTkgLTcuODg1IDUuOTM5IEMtNS4zMTMgMy44MTYgLTIuNzggMS44NTQgMCAwIFogIiBmaWxsPSIjQUQ3NjdCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3NDksODQpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjAxNiAzLjUyMSAyLjgzIDcuMDUxIDMuNjg4IDExIEMzLjk1OSAxMi4yMTcgNC4yMzEgMTMuNDM0IDQuNTEyIDE0LjY4OCBDNC45NDggMTcuNjQ0IDUuMDI0IDE5LjI1MSA0IDIyIEMzLjUxOCAyMC43NTEgMy4wNCAxOS41MDEgMi41NjIgMTguMjUgQzIuMjk2IDE3LjU1NCAyLjAyOSAxNi44NTggMS43NTQgMTYuMTQxIEMwLjM3MSAxMi4yMTQgLTAuMTE3IDguOTI4IC0wLjA2MiA0Ljc1IEMtMC4wNTMgMy44NTggLTAuMDQ0IDIuOTY2IC0wLjAzNSAyLjA0NyBDLTAuMDI0IDEuMzcxIC0wLjAxMiAwLjY5NiAwIDAgWiAiIGZpbGw9IiNBQzc5ODAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQwNiw0MjcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAgMS4zMiAwIDIgMCBDMiAyLjMxIDIgNC42MiAyIDcgQzAuMzUgNy4zMyAtMS4zIDcuNjYgLTMgOCBDLTMuMzMgNi42OCAtMy42NiA1LjM2IC00IDQgQy00LjY2IDQgLTUuMzIgNCAtNiA0IEMtNi4zMyA0LjY2IC02LjY2IDUuMzIgLTcgNiBDLTcuMzMgNC4zNSAtNy42NiAyLjcgLTggMSBDLTcuMzQgMSAtNi42OCAxIC02IDEgQy02IDEuNjYgLTYgMi4zMiAtNiAzIEMtNS4wMSAzLjE2NSAtNS4wMSAzLjE2NSAwIDQgQzAgMi42OCAwIDEuMzYgMCAwIFogIiBmaWxsPSIjQ0E5OTlGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MjIsMjc2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC40MDIgMC4wMSAwLjQwMiAwLjAxIDIuNDM4IDAuMDYyIEMyLjQzOCAwLjcyMyAyLjQzOCAxLjM4MiAyLjQzOCAyLjA2MiBDMy4wOTcgMi4wNjIgMy43NTggMi4wNjIgNC40MzggMi4wNjIgQzQuNDM4IDMuMzgyIDQuNDM4IDQuNzAyIDQuNDM4IDYuMDYyIEMzLjExNyA2LjM5MiAxLjc5OCA2LjcyMyAwLjQzOCA3LjA2MiBDMC4xMDcgNS40MTMgLTAuMjIyIDMuNzYyIC0wLjU2MiAyLjA2MiBDLTEuMDE2IDIuNTU4IC0xLjQ3IDMuMDUzIC0xLjkzOCAzLjU2MiBDLTMuNTYyIDUuMDYyIC0zLjU2MiA1LjA2MiAtNS41NjIgNS4wNjIgQy0zLjE1IDAuMDc3IC0zLjE1IDAuMDc3IDAgMCBaICIgZmlsbD0iI0JBODI4QSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODc5LjU2MjUsMjcxLjkzNzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuOTkgMC42NiAxLjk4IDEgMyBDMC40NTcgMy4zMjYgLTAuMDg1IDMuNjUyIC0wLjY0NSAzLjk4OCBDLTEuMzYgNC40MjUgLTIuMDc1IDQuODYyIC0yLjgxMiA1LjMxMiBDLTMuNTIgNS43NDIgLTQuMjI4IDYuMTcxIC00Ljk1NyA2LjYxMyBDLTYuODkgNy45MjUgLTguNDE0IDkuMjk0IC0xMCAxMSBDLTEwLjY2IDEwLjY3IC0xMS4zMiAxMC4zNCAtMTIgMTAgQy04LjQ1IDUuNDA1IC01LjUyMyAyLjIzNSAwIDAgWiAiIGZpbGw9IiNGOEQ3RDMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDc2NSwyMzcpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjE1OSAzLjQ3OCAwLjcwOCA1LjQ1OSAwIDkgQy0wLjY2IDguMDEgLTEuMzIgNy4wMiAtMiA2IEMtNi45NSA2LjMzIC0xMS45IDYuNjYgLTE3IDcgQy0xMi41NjIgNC43ODEgLTguMzk3IDMuODUzIC0zLjU4MiAyLjc4MSBDLTIuNzMgMi41MjMgLTEuODc4IDIuMjY2IC0xIDIgQy0wLjY3IDEuMzQgLTAuMzQgMC42OCAwIDAgWiAiIGZpbGw9IiNENDc3ODEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUxOCw1MDUpIi8+DQo8cGF0aCBkPSJNMCAwIEMtNi4zOTcgNC4xNCAtMTEuNTEzIDUuMjU4IC0xOSA1IEMtMTYuODUzIDIuODUzIC0xNS45MjIgMi40NTcgLTEzIDIgQy0xMi4zNCAyLjMzIC0xMS42OCAyLjY2IC0xMSAzIEMtMTAuNjcgMi4zNCAtMTAuMzQgMS42OCAtMTAgMSBDLTkuMzQgMS4zMyAtOC42OCAxLjY2IC04IDIgQy03LjY3IDEuMzQgLTcuMzQgMC42OCAtNyAwIEMtMi41MjUgLTEuMjYyIC0yLjUyNSAtMS4yNjIgMCAwIFogIiBmaWxsPSIjRjVEOEQ2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyNDksMjM5KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzAuNDg0IDYuNDk5IC0wLjQ2NyAxMi42NjIgLTIgMTkgQy0yLjY2IDE5IC0zLjMyIDE5IC00IDE5IEMtMy41OTEgMTIuMjM4IC0yLjQzIDYuMzI4IDAgMCBaICIgZmlsbD0iIzlFNzA3NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQ1LDUwOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuOTY3IDMuNTYgNS4zODEgNy42NTIgNyAxMiBDNi42NyAxMi42NiA2LjM0IDEzLjMyIDYgMTQgQzUuMzQgMTQgNC42OCAxNCA0IDE0IEMzLjEzMSAxMi40MjUgMi4yOCAxMC44MzkgMS40MzggOS4yNSBDMC45NjIgOC4zNjggMC40ODYgNy40ODcgLTAuMDA0IDYuNTc4IEMtMS4wOCAzLjc5MyAtMS4wNjUgMi43MyAwIDAgWiAiIGZpbGw9IiNGMEI1QjciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ1MywyNTIpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAuMTY1IDAuOTkgMC4xNjUgNiAxIEM1LjY3IDIuOTggNS4zNCA0Ljk2IDUgNyBDNC4zNCA2LjM0IDMuNjggNS42OCAzIDUgQzIuNjcgNS4xNjUgMi42NyA1LjE2NSAxIDYgQzEgNS4wMSAxIDQuMDIgMSAzIEMwLjU0NiAzLjgyNSAwLjA5MiA0LjY1IC0wLjM3NSA1LjUgQy0wLjkxMSA2LjMyNSAtMS40NDcgNy4xNSAtMiA4IEMtMi42NiA4IC0zLjMyIDggLTQgOCBDLTIuODc1IDUuMDI4IC0xLjc3NyAyLjY2NiAwIDAgWiAiIGZpbGw9IiNFNUM1QzYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDM0MSwxNzMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuNjYgMC42NiAxLjMyIDEgMiBDMC4zNCAxLjY3IC0wLjMyIDEuMzQgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaIE0tMyAyIEMtMi4zNCAyLjMzIC0xLjY4IDIuNjYgLTEgMyBDLTQgNiAtNyA5IC0xMCAxMiBDLTEwIDkgLTEwIDkgLTguNDY5IDcuMTc2IEMtNy44MTkgNi41NjEgLTcuMTY5IDUuOTQ2IC02LjUgNS4zMTIgQy01Ljg1IDQuNjkgLTUuMjAxIDQuMDY3IC00LjUzMSAzLjQyNiBDLTQuMjc5IDMuMTkxIC00LjI3OSAzLjE5MSAtMyAyIFogTS0xMyAxMiBDLTEyLjM0IDEyIC0xMS42OCAxMiAtMTEgMTIgQy0xMi4zNyAxNS4xNjEgLTEyLjk4OSAxNS45OTMgLTE2IDE4IEMtMTUgMTYgLTE0IDE0IC0xMyAxMiBaICIgZmlsbD0iI0Y4QkNCRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzk2LDU2KSIvPg0KPHBhdGggZD0iTTAgMCBDMS41MzggMy4wNzUgMC4zNjYgNS4zNDcgLTAuNDM4IDguNjI1IEMtMC43MjUgOS44MTQgLTEuMDEyIDExLjAwMiAtMS4zMDkgMTIuMjI3IEMtMS41MzcgMTMuMTQyIC0xLjc2NSAxNC4wNTcgLTIgMTUgQy0yLjY2IDE1IC0zLjMyIDE1IC00IDE1IEMtNC4yOTMgOS4zNDEgLTQuMDM1IDUuOTc4IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNGOEMzQzIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUyNyw1MjEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDMS43NzYgMS4xODggMS43NzYgMS4xODggMC42NDUgMi4xMzcgQy0yLjI0OSA0LjU4NiAtNS4wMDQgNy4wMDQgLTcuNjI1IDkuNzUgQy0xMC4wMjkgMTIuMDI4IC0xMS44NjkgMTMuMDE2IC0xNSAxNCBDLTE1IDEzLjM0IC0xNSAxMi42OCAtMTUgMTIgQy0xMi43MjIgMTAuMDY5IC0xMC40MzggOC4yNCAtOC4wNjIgNi40MzggQy02Ljc2MSA1LjQzNyAtNS40NjEgNC40MzUgLTQuMTYgMy40MzQgQy0zLjYzOSAzLjAzMiAtMy42MzkgMy4wMzIgLTEgMSBDLTAuNjcgMC42NyAtMC4zNCAwLjM0IDAgMCBaICIgZmlsbD0iI0U2QzNDMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQwLDE5MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNDM4IDIuNDM4IDMuNjIzIDQuODUyIDUgOCBDNC42NyA4LjY2IDQuMzQgOS4zMiA0IDEwIEM0IDEwLjY2IDQgMTEuMzIgNCAxMiBDMy42NyAxMi42NiAzLjM0IDEzLjMyIDMgMTQgQy0xLjA2MiA3Ljk2OSAtMS4wNjIgNy45NjkgLTAuNzUgMy4wNjIgQy0wLjUwMyAyLjA1MiAtMC4yNTUgMS4wNDEgMCAwIFogIiBmaWxsPSIjRDlCMUIyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2MzAsMTYyKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjMzIDAgMC42NiAwIDEgQy0yLjM3NCAxLjUwNyAtNC43NDkgMi4wMDYgLTcuMTI1IDIuNSBDLTcuNDU4IDIuNTcyIC03LjQ1OCAyLjU3MiAtOS4xNDEgMi45MzQgQy0xMy4xNjEgMy43NjEgLTE2Ljg5OSA0LjE1MyAtMjEgNCBDLTIwIDIgLTIwIDIgLTE4LjMyIDEuMzY3IEMtMTIuMTU2IC0wLjAxNSAtNi4zMDMgLTAuMjEyIDAgMCBaICIgZmlsbD0iI0FDNzI3OSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDY3LDIwKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwIDAuNjYgMCAxIDAgQzEuMTk4IDYuNzA1IDEuMzA4IDEyLjY1MiAtMSAxOSBDLTEuMzMgMTkgLTEuNjYgMTkgLTIgMTkgQy0yLjIxNCAxMi4zNTYgLTEuNTEyIDYuNDY4IDAgMCBaICIgZmlsbD0iIzlCNkM3MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTM2LDU0OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMwLjQ2MiA1LjY5MSAtMC4xNCAxMS4zNDkgLTEgMTcgQy0xLjY2IDE3IC0yLjMyIDE3IC0zIDE3IEMtMy4zNDUgMTAuNjY2IC0yLjI5MyA1Ljg5NyAwIDAgWiAiIGZpbGw9IiNBRDc3N0EiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQwOCwzODkpIi8+DQo8cGF0aCBkPSJNMCAwIEMzIDEgMyAxIDQuODc1IDMuMzc1IEM4LjQ3NyA3LjgyNSAxMi42MSA5LjM3IDE4IDExIEMxOCAxMS4zMyAxOCAxMS42NiAxOCAxMiBDMTEuNDcyIDExLjg4MyA4LjQ0OSAxMC4yODEgMy42NjQgNS44ODcgQzIuMDA5IDQuMDEgMC45OTggMi4yODMgMCAwIFogIiBmaWxsPSIjQjg5NTk2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3NTMsMjg1KSIvPg0KPHBhdGggZD0iTTAgMCBDMi4zNSAwLjkxNCA0LjY0OCAxLjgxMiA2Ljg3NSAzIEM5LjgxNiA0LjM4NCAxMi44NjggNS4xNTcgMTYgNiBDMTYgNi42NiAxNiA3LjMyIDE2IDggQzkuMTk5IDcuMDk5IDQuODQ5IDUuOTc3IDAgMSBDMCAwLjY3IDAgMC4zNCAwIDAgWiAiIGZpbGw9IiNERkFBQUIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDEyMiwyODUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuNjYgMC42NiAxLjMyIDEgMiBDMC4zNCAyIC0wLjMyIDIgLTEgMiBDLTEuMzMgMi45OSAtMS42NiAzLjk4IC0yIDUgQy00LjIxNSA2LjM4NyAtNC4yMTUgNi4zODcgLTYuOTM4IDcuNjg4IEMtNy4zODUgNy45MDYgLTcuMzg1IDcuOTA2IC05LjY1MiA5LjAxMiBDLTEyIDEwIC0xMiAxMCAtMTQgMTAgQy0xNCA5LjM0IC0xNCA4LjY4IC0xNCA4IEMtOS4zOCA1LjM2IC00Ljc2IDIuNzIgMCAwIFogIiBmaWxsPSIjRkFFM0UwIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgyODgsMjI4KSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjY2IDAuNjYgMS4zMiAxIDIgQzAuMDEgMi4zMyAtMC45OCAyLjY2IC0yIDMgQy0wLjY4IDMuNjYgMC42NCA0LjMyIDIgNSBDLTIuOTUgNS4zMyAtNy45IDUuNjYgLTEzIDYgQy0xMyA1LjY3IC0xMyA1LjM0IC0xMyA1IEMtMTEuMDIgNC4zNCAtOS4wNCAzLjY4IC03IDMgQy03LjY2IDIuMzQgLTguMzIgMS42OCAtOSAxIEMtNy41MTUgMC44MzUgLTcuNTE1IDAuODM1IDAgMCBaICIgZmlsbD0iI0YzRDdEOCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQ3LDIwNikiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjY2IDAgLTEuMzIgMCAtMiAwIEMtMiAxLjMyIC0yIDIuNjQgLTIgNCBDLTQuMzEgNCAtNi42MiA0IC05IDQgQy04LjY3IDIuMzUgLTguMzQgMC43IC04IC0xIEMtMy4zNzUgLTIuMjUgLTMuMzc1IC0yLjI1IDAgMCBaICIgZmlsbD0iI0UwQjdCNiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjM1LDIwNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNjQ5IDAuNjE1IDUuMjkzIDEuMjQxIDcuOTM4IDEuODc1IEM4LjY5MiAyLjA0OSA5LjQ0NyAyLjIyMyAxMC4yMjUgMi40MDIgQzEyLjE2NiAyLjg3MiAxNC4wODUgMy40MyAxNiA0IEMxNi4zMyA0LjY2IDE2LjY2IDUuMzIgMTcgNiBDMTAuNDQxIDUuNjEgNS4wNTUgNC41NzkgLTEgMiBDLTAuNjcgMS4zNCAtMC4zNCAwLjY4IDAgMCBaICIgZmlsbD0iI0JBODA4OSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTIsMTgzKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjE2NSAwLjMzIDAuMTY1IDIgMSBDMy41MTkgNy4yMjkgMy41NTYgMTMuNzc1IDIgMjAgQzEuNjcgMjAgMS4zNCAyMCAxIDIwIEMwLjY3IDEzLjQgMC4zNCA2LjggMCAwIFogIiBmaWxsPSIjQUU3NDdEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5NTQsMTI1KSIvPg0KPHBhdGggZD0iTTAgMCBDNi44ODggLTAuNjI2IDEyLjU4OSAxLjY0MiAxOSA0IEMxNy4yMDMgNS4wNzggMTcuMjAzIDUuMDc4IDE1IDYgQzEzLjI5NSA1LjM0NCAxMS41OTEgNC42NzIgOS45NDkgMy44NzEgQzYuNzQ0IDIuNDM5IDMuNDE2IDEuNzc5IDAgMSBDMCAwLjY3IDAgMC4zNCAwIDAgWiAiIGZpbGw9IiNCODY0NkMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ5NSw2MzcpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAgMS45OCAwIDMgMCBDMyAxLjk4IDMgMy45NiAzIDYgQzUuOTcgNiA4Ljk0IDYgMTIgNiBDOC4wOTYgNy45NTIgNS4yNzggOC41MDYgMSA5IEMwLjY3IDYuMDMgMC4zNCAzLjA2IDAgMCBaICIgZmlsbD0iI0M4NkU3NyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDY2LDYxNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMyLjIyMSA2LjA5OCAyLjAxMiAxMS4yMTYgMCAxNyBDLTAuNjYgMTYuNjcgLTEuMzIgMTYuMzQgLTIgMTYgQy0xLjM0IDEwLjcyIC0wLjY4IDUuNDQgMCAwIFogIiBmaWxsPSIjRjRCQkJEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NDQsNTA0KSIvPg0KPHBhdGggZD0iTTAgMCBDMS4zMiAwLjY2IDIuNjQgMS4zMiA0IDIgQy0xLjk0NiA1LjAzOSAtNy4zNjkgNS42NTIgLTE0IDYgQy0xMS41NDMgMy41NDMgLTkuNzg1IDMuMjcxIC02LjQzOCAyLjQzOCBDLTEuMDk3IDEuMDk3IC0xLjA5NyAxLjA5NyAwIDAgWiAiIGZpbGw9IiNCRjY2NzEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUyMyw0NDQpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjMyIDAuMzMgMi42NCAwLjY2IDQgMSBDNC4zMyAyLjk4IDQuNjYgNC45NiA1IDcgQzMuNjggNy45OSAyLjM2IDguOTggMSAxMCBDLTAuNjA3IDYuNzg1IC0wLjA1NyAzLjU2NCAwIDAgWiAiIGZpbGw9IiNCRTZFN0QiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYzLDI2NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjY2IDUuNjEgLTEuMzIgMTEuMjIgLTIgMTcgQy00IDE2IC00IDE2IC01IDE0IEMtNC4zNCAxNCAtMy42OCAxNCAtMyAxNCBDLTMgMTAuMzcgLTMgNi43NCAtMyAzIEMtMy45OSAyLjY3IC00Ljk4IDIuMzQgLTYgMiBDLTMgMCAtMyAwIDAgMCBaICIgZmlsbD0iI0I2NjQ3MyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTExLDI2NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuOTggMC42NiAzLjk2IDEuMzIgNiAyIEM1Ljk3OSAyLjg0NiA1Ljk1OSAzLjY5MSA1LjkzOCA0LjU2MiBDNi4wMDIgOC4xMTkgNi40MzkgMTEuNDkxIDcgMTUgQzYuMDEgMTQuNjcgNS4wMiAxNC4zNCA0IDE0IEMzLjg5NyAxMi45ODkgMy43OTQgMTEuOTc5IDMuNjg4IDEwLjkzOCBDMi45NjMgNi43ODggMS43NzcgMy43ODYgMCAwIFogIiBmaWxsPSIjRTVBQkFCIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4NjUsMjIzKSIvPg0KPHBhdGggZD0iTTAgMCBDMiAwIDIgMCAzLjcyNyAxLjY4IEM0LjM1MyAyLjQwNCA0Ljk4IDMuMTI5IDUuNjI1IDMuODc1IEM2LjI1NyA0LjU5NCA2Ljg4OCA1LjMxNCA3LjUzOSA2LjA1NSBDOSA4IDkgOCA5IDEwIEM3LjM1IDkuNjcgNS43IDkuMzQgNCA5IEM0IDguMzQgNCA3LjY4IDQgNyBDMy4zNCA3IDIuNjggNyAyIDcgQzEuMzQgNC42OSAwLjY4IDIuMzggMCAwIFogIiBmaWxsPSIjRjNBOEIyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1NywxODgpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDMiAxLjk5IDIgMi45OCAyIDQgQy0wLjE4OCA1LjYwNSAtMC4xODggNS42MDUgLTMgNy4xODggQy0zLjkyOCA3LjcxNyAtNC44NTYgOC4yNDcgLTUuODEyIDguNzkzIEMtNi41MzQgOS4xOTEgLTcuMjU2IDkuNTkgLTggMTAgQy03LjQ0NCA2LjQwMSAtNi4yNTEgNS4wMDEgLTMuNDM4IDIuNzUgQy0yLjc5NyAyLjIyOSAtMi4xNTYgMS43MDggLTEuNDk2IDEuMTcyIEMtMS4wMDIgMC43ODUgLTAuNTA5IDAuMzk4IDAgMCBaICIgZmlsbD0iI0VDOTVBMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTEwLDE4MCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzUuMDU1IDAuNzc4IDEwLjAxNyAxLjg1OSAxNSAzIEMxNSAzLjY2IDE1IDQuMzIgMTUgNSBDOS4zODQgNS4yOSA1LjkwMiA1LjEwOCAxIDIgQzAuNjcgMS4zNCAwLjM0IDAuNjggMCAwIFogIiBmaWxsPSIjRUNCN0JBIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MDcsNjQyKSIvPg0KPHBhdGggZD0iTTAgMCBDMC42MjkgMC4wMSAwLjYyOSAwLjAxIDMuODEyIDAuMDYyIEMzLjgxMiAwLjcyMiAzLjgxMiAxLjM4MyAzLjgxMiAyLjA2MiBDMC4zNjIgNC4zNjMgLTEuMTMzIDQuNDk0IC01LjE4OCA0LjA2MiBDLTUuODQ4IDMuMDcyIC02LjUwNyAyLjA4MiAtNy4xODggMS4wNjIgQy00LjQzNyAwLjE0NiAtMi44MjggLTAuMDQ2IDAgMCBaICIgZmlsbD0iI0Q2N0Q4NiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDgzLjE4NzUsNjMwLjkzNzUpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjUwNCAzLjkxNCAwLjQ2NiA2LjcyIC0wLjc1IDEwLjYyNSBDLTAuOTIzIDExLjE5OSAtMC45MjMgMTEuMTk5IC0xLjc5NyAxNC4xMDIgQy0zIDE3IC0zIDE3IC02IDE5IEMtNC4zMTkgMTIuNTEzIC0yLjQ2OSA2LjIzMiAwIDAgWiAiIGZpbGw9IiNBMDUyNUIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUzMCwyMjMpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk1MyAwLjA5OCAxLjkwNSAwLjE5NiAyLjg4NyAwLjI5NyBDMy44MzIgMC4zODUgNC43NzYgMC40NzIgNS43NSAwLjU2MiBDOC41OSAxLjA1IDEwLjk0OCAxLjg4IDEzLjU3NCAzLjA0NyBDMTMuNTc0IDMuMzc3IDEzLjU3NCAzLjcwNyAxMy41NzQgNC4wNDcgQzcuNTYxIDMuNDY4IDEuNTY1IDIuODIzIC00LjQyNiAyLjA0NyBDLTIuNDI2IDAuMDQ3IC0yLjQyNiAwLjA0NyAwIDAgWiAiIGZpbGw9IiNCNjgxODYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE1MS40MjU3ODEyNSw0MC45NTMxMjUpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAgMC42NiAwIDEgMCBDMS4wMjcgMi4yOTIgMS4wNDYgNC41ODMgMS4wNjIgNi44NzUgQzEuMDc0IDguMTUxIDEuMDg2IDkuNDI3IDEuMDk4IDEwLjc0MiBDMSAxNCAxIDE0IDAgMTYgQzAuNjYgMTYuMzMgMS4zMiAxNi42NiAyIDE3IEMwLjAyIDE3IC0xLjk2IDE3IC00IDE3IEMtMi4xMjUgMTIuMTI1IC0yLjEyNSAxMi4xMjUgLTEgMTEgQy0wLjc2NiA5LjE1MSAtMC41ODcgNy4yOTUgLTAuNDM4IDUuNDM4IEMtMC4zNTQgNC40MjYgLTAuMjcgMy40MTQgLTAuMTg0IDIuMzcxIEMtMC4xMjMgMS41ODkgLTAuMDYyIDAuODA2IDAgMCBaICIgZmlsbD0iI0VCQThBQSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQ5LDM4MykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMCAxLjk4IDAgMyAwIEMyLjcxNSAxLjQxOCAyLjQyMiAyLjgzNCAyLjEyNSA0LjI1IEMxLjk2MyA1LjAzOSAxLjggNS44MjggMS42MzMgNi42NDEgQzEuMDA4IDguOTY4IDAuMTUyIDEwLjg5IC0xIDEzIEMtMS42NiAxMyAtMi4zMiAxMyAtMyAxMyBDLTMuMzMgMTIuMDEgLTMuNjYgMTEuMDIgLTQgMTAgQy0zLjM0IDkuMDEgLTIuNjggOC4wMiAtMiA3IEMwIDIuNDQ0IDAgMi40NDQgMCAwIFogIiBmaWxsPSIjRjhENUQxIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1MDUsMjgwKSIvPg0KPHBhdGggZD0iTTAgMCBDMC4zMyAwLjk5IDAuNjYgMS45OCAxIDMgQy0wLjE4OCA1LjMzIC0xLjQwMiA3LjQzOCAtMi44MTIgOS42MjUgQy0zLjE4MiAxMC4yMjMgLTMuNTUxIDEwLjgyMSAtMy45MzIgMTEuNDM4IEMtNi43MTcgMTUuODU5IC02LjcxNyAxNS44NTkgLTkgMTcgQy04LjM1OCAxMi44ODUgLTYuMTMgOS42OTYgLTMuOTM4IDYuMjUgQy0zLjU2IDUuNjQ4IC0zLjE4MyA1LjA0NiAtMi43OTUgNC40MjYgQy0xLjg2OCAyLjk0OCAtMC45MzUgMS40NzMgMCAwIFogIiBmaWxsPSIjQTg3NzdFIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MzcsMjA5KSIvPg0KPHBhdGggZD0iTTAgMCBDOC41NzEgLTAuMjg2IDguNTcxIC0wLjI4NiAxMiAyIEMxMS4zNCAzLjMyIDEwLjY4IDQuNjQgMTAgNiBDOS42NyA1LjM0IDkuMzQgNC42OCA5IDQgQzYuNjkgNCA0LjM4IDQgMiA0IEMyLjY2IDMuMzQgMy4zMiAyLjY4IDQgMiBDMi42OCAxLjM0IDEuMzYgMC42OCAwIDAgWiAiIGZpbGw9IiNBRDU0NjIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDg0MiwyMDApIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDIuNjQgMCA1LjI4IDAgOCBDLTEuMzIgNy42NyAtMi42NCA3LjM0IC00IDcgQy0zLjAxIDcgLTIuMDIgNyAtMSA3IEMtMSA2LjM0IC0xIDUuNjggLTEgNSBDLTIuNjUgNS4zMyAtNC4zIDUuNjYgLTYgNiBDLTYuMzMgNS4wMSAtNi42NiA0LjAyIC03IDMgQy0xLjEyNSAwIC0xLjEyNSAwIDAgMCBaICIgZmlsbD0iI0VFRDBEMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzQ4LDE5NikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC4zMyAxLjMyIDAuNjYgMiAxIEMtMS4wMzcgNC44MTggLTMuODggOC4yOSAtOCAxMSBDLTguOTkgMTAuNjcgLTkuOTggMTAuMzQgLTExIDEwIEMtMTAuMzgxIDkuNzUyIC05Ljc2MyA5LjUwNSAtOS4xMjUgOS4yNSBDLTYuNjQ5IDcuNzk0IC02LjA0OSA2LjYyMiAtNSA0IEMtNC4zNCA0IC0zLjY4IDQgLTMgNCBDLTMgMy4zNCAtMyAyLjY4IC0zIDIgQy0yLjAxIDEuMzQgLTEuMDIgMC42OCAwIDAgWiAiIGZpbGw9IiNGNEE3QjAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkxNywxODYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAuMzMgMS45OCAwLjY2IDMgMSBDMi4yOTkgMS42ODEgMS41OTcgMi4zNjEgMC44NzUgMy4wNjIgQy0yLjI3OSA2LjIwOCAtNS4xMzkgOS41ODkgLTggMTMgQy04Ljc3NyAxMS4yOTcgLTguNzc3IDExLjI5NyAtOSA5IEMtNy4xMjkgNi42NDEgLTcuMTI5IDYuNjQxIC00LjU2MiA0LjI1IEMtMy43MTggMy40NTEgLTIuODc0IDIuNjUyIC0yLjAwNCAxLjgyOCBDLTEuMzQzIDEuMjI1IC0wLjY4MSAwLjYyMiAwIDAgWiAiIGZpbGw9IiNGQURCRDYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU3NiwxNDApIi8+DQo8cGF0aCBkPSJNMCAwIEM0LjA4NiAxLjUyOCA1Ljc5OCA0LjExMSA4LjI1IDcuNjI1IEM4Ljk1NiA4LjYyOCA5LjY2MyA5LjYzMSAxMC4zOTEgMTAuNjY0IEMxMC42NTYgMTEuMDQ5IDEwLjY1NiAxMS4wNDkgMTIgMTMgQzExLjM0IDEzLjY2IDEwLjY4IDE0LjMyIDEwIDE1IEM4LjUxOSAxMi44NzYgNy4wNCAxMC43NTEgNS41NjIgOC42MjUgQzUuMTQyIDguMDIyIDQuNzIxIDcuNDE4IDQuMjg3IDYuNzk3IEMxLjExMyAyLjIyNyAxLjExMyAyLjIyNyAwIDAgWiAiIGZpbGw9IiNBRTdDODEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDkzMSw3OSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjIxOCA2LjAwMiAwLjUwNiAxMS4xOTIgLTEgMTcgQy0xLjMzIDE3IC0xLjY2IDE3IC0yIDE3IEMtMi4wNTQgMTQuNzI5IC0yLjA5MyAxMi40NTggLTIuMTI1IDEwLjE4OCBDLTIuMTQ4IDguOTIzIC0yLjE3MSA3LjY1OCAtMi4xOTUgNi4zNTUgQy0yIDMgLTIgMyAwIDAgWiAiIGZpbGw9IiNFOEE1QUEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUzNCw1NTEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjMzIDAuOTkgMC42NiAxLjk4IDEgMyBDLTAuNjU5IDUuMjg4IC0xLjYyMyA2LjU2NSAtNCA4IEMtNy43MDMgOC40NDIgLTExLjI4OCA4LjI5MyAtMTUgOCBDLTE1LjMzIDcuMzQgLTE1LjY2IDYuNjggLTE2IDYgQy0xNS42NjggNi4wMjkgLTE1LjY2OCA2LjAyOSAtMTMuOTg4IDYuMTc2IEMtNi42ODkgNi41NDkgLTYuNjg5IDYuNTQ5IC0yLjkzOCAzLjU2MiBDLTIuMjk4IDIuNzE3IC0xLjY1OSAxLjg3MSAtMSAxIEMtMC42NyAwLjY3IC0wLjM0IDAuMzQgMCAwIFogIiBmaWxsPSIjQTU1MzVEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0NzYsNDMxKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAzIDAgMyAtMS41NzQgNC42MDUgQy0xLjkyMyA0Ljg2NyAtMS45MjMgNC44NjcgLTMuNjg4IDYuMTg4IEMtNC4zNzIgNi43MTcgLTUuMDU2IDcuMjQ3IC01Ljc2MiA3Ljc5MyBDLTguMzc1IDkuMjAyIC0xMC4wNzQgOS4yMzEgLTEzIDkgQy0xMC44NDIgNi42MjUgLTguODQzIDUuMjc5IC01LjkzOCAzLjkzOCBDLTMuNDIyIDIuNzcxIC0xLjk4OSAxLjk4OSAwIDAgWiAiIGZpbGw9IiNEQkFEQUYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDIxNywyODQpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjgyNSAwLjE2NSAwLjgyNSAwLjE2NSA1IDEgQzUuMTAzIDEuNTk4IDUuMjA2IDIuMTk2IDUuMzEyIDIuODEyIEM2LjA4OSA1LjI4MiA3LjA3MSA2LjMyMyA5IDggQzguNjcgOC42NiA4LjM0IDkuMzIgOCAxMCBDNi42NTggOC45MDcgNS4zMjcgNy44IDQgNi42ODggQzMuNjI5IDYuMzggMy42MjkgNi4zOCAxLjc1IDQuODI0IEMwIDMgMCAzIDAgMCBaICIgZmlsbD0iI0YzRDJEMSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjMxLDE4NikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMyLjMzIDAuOTkgMi42NiAxLjk4IDMgMyBDMi42NyAzLjY2IDIuMzQgNC4zMiAyIDUgQy0wLjg4MiA1Ljk2MSAtMi42OTkgNi4xMDYgLTUuNjg4IDYuMDYyIEMtNi4wOTIgNi4wNTggLTYuMDkyIDYuMDU4IC04LjEzNyA2LjAzNSBDLTguNDQ0IDYuMDI5IC04LjQ0NCA2LjAyOSAtMTAgNiBDLTYuODEyIDMuODc1IC00LjczNSAzLjQ5OCAtMSAzIEMtMC42NyAyLjAxIC0wLjM0IDEuMDIgMCAwIFogIiBmaWxsPSIjQkE3RTg1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2OTIsMTQxKSIvPg0KPHBhdGggZD0iTTAgMCBDLTUuMjkyIDIuODQ5IC05Ljk1NCA0LjI4OCAtMTYgNCBDLTE1IDIgLTE1IDIgLTEyLjg5MSAxLjExMyBDLTEyLjAxOSAwLjg0OSAtMTEuMTQ4IDAuNTg1IC0xMC4yNSAwLjMxMiBDLTkuMzg5IDAuMDQxIC04LjUyOCAtMC4yMzEgLTcuNjQxIC0wLjUxMiBDLTQuNzYxIC0xLjA0NCAtMi44MDcgLTAuNzUyIDAgMCBaICIgZmlsbD0iI0FFNUE2NCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTUwLDExOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQy0wLjMzIDAuNjYgLTAuNjYgMS4zMiAtMSAyIEMtMi4zMiAyIC0zLjY0IDIgLTUgMiBDLTUgMi42NiAtNSAzLjMyIC01IDQgQy04LjYyIDUuMzE2IC0xMS4wOTYgNiAtMTUgNiBDLTE1IDUuMzQgLTE1IDQuNjggLTE1IDQgQy0xMy40NDIgMy4zMjIgLTExLjg3OCAyLjY1OCAtMTAuMzEyIDIgQy05LjQ0MiAxLjYyOSAtOC41NzIgMS4yNTcgLTcuNjc2IDAuODc1IEMtNC45NDMgLTAuMDE5IC0yLjg1MyAtMC4xNjQgMCAwIFogIiBmaWxsPSIjQTQ1MjVEIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNjMsMTEzKSIvPg0KPHBhdGggZD0iTTAgMCBDMCAwLjMzIDAgMC42NiAwIDEgQy0yLjk3IDEuMzMgLTIuOTcgMS4zMyAtMTggMyBDLTE4IDIuMzQgLTE4IDEuNjggLTE4IDEgQy0xMS42MTggLTEuMDA5IC02LjU5NCAtMSAwIDAgWiAiIGZpbGw9IiNCQjhEOTIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgzNiw2OCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxLjA2MSAxLjAzNiAxLjEyMSAyLjA3MyAxLjE4NCAzLjE0MSBDMS4yNjggNC41MSAxLjM1MyA1Ljg4IDEuNDM4IDcuMjUgQzEuNDc3IDcuOTMyIDEuNTE2IDguNjE0IDEuNTU3IDkuMzE2IEMxLjc2NyAxMi42NDQgMi4wMTkgMTUuODAzIDMgMTkgQzAuOTg0IDE3LjQ4NCAwLjk4NCAxNy40ODQgLTEgMTUgQy0xLjEzIDEyLjIzMiAtMS4wNzMgOS45NiAtMC43NSA3LjI1IEMtMC42ODQgNi41NTMgLTAuNjE5IDUuODU1IC0wLjU1MSA1LjEzNyBDLTAuMzg2IDMuNDIzIC0wLjE5NiAxLjcxMSAwIDAgWiAiIGZpbGw9IiNCNzY2NkIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ1MSw1MzQpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC40OTUgMC40OTUgLTAuNDk1IDAuNDk1IC0zIDMgQy0zIDIuMzQgLTMgMS42OCAtMyAxIEMtNC4wNzIgMS41MTYgLTUuMTQ1IDIuMDMxIC02LjI1IDIuNTYyIEMtOS4yNTMgNC4wMDYgLTEwLjgzMiA0LjA1OCAtMTQgMyBDLTQuNTkgLTEuNzc3IC00LjU5IC0xLjc3NyAwIDAgWiAiIGZpbGw9IiNDQjZGN0EiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDUzMyw0NTcpIi8+DQo8cGF0aCBkPSJNMCAwIEMyLjMxIDAuMzMgNC42MiAwLjY2IDcgMSBDNyAyLjY1IDcgNC4zIDcgNiBDNi4wMSA2LjMzIDUuMDIgNi42NiA0IDcgQzQgNi4zNCA0IDUuNjggNCA1IEMzLjM0IDUgMi42OCA1IDIgNSBDMS4zNCAzLjM1IDAuNjggMS43IDAgMCBaICIgZmlsbD0iI0QwODk4RCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODY4LDIxNykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC42NiAxLjMyIDEuMzIgMiAyIEMwLjIzOCAzLjIgLTEuNTM1IDQuMzg1IC0zLjMxMiA1LjU2MiBDLTMuODA2IDUuODkzIC0zLjgwNiA1Ljg5MyAtNi4zMDEgNy41NjYgQy03LjE5MiA4LjAzOSAtOC4wODIgOC41MTMgLTkgOSBDLTkuOTkgOC42NyAtMTAuOTggOC4zNCAtMTIgOCBDLTEwLjUzMiA1LjA2NSAtOC4zMDcgNC4zOTIgLTUuNDM4IDIuODc1IEMtNC40MjYgMi4zMzYgLTMuNDE0IDEuNzk3IC0yLjM3MSAxLjI0MiBDLTEuNTg5IDAuODMyIC0wLjgwNiAwLjQyMiAwIDAgWiAiIGZpbGw9IiNGNkREREIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDI5NywyMTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjk5IDAuMzMgMS45OCAwLjY2IDMgMSBDMi42NyAxLjY2IDIuMzQgMi4zMiAyIDMgQy0yLjQxIDQuNDcgLTYuOTcyIDQuOTEgLTExLjI1NCAyLjk4OCBDLTExLjU0MiAyLjgyNSAtMTEuNTQyIDIuODI1IC0xMyAyIEMtMTIuMjI5IDEuOTM5IC0xMS40NTggMS44NzkgLTEwLjY2NCAxLjgxNiBDLTEwLjE2MyAxLjc3NSAtMTAuMTYzIDEuNzc1IC03LjYyNSAxLjU2MiBDLTYuNjI3IDEuNDgxIC01LjYzIDEuNCAtNC42MDIgMS4zMTYgQy0yIDEgLTIgMSAwIDAgWiAiIGZpbGw9IiNFODlEQTMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDY4OSwxNDEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwIDAuOTkgMCAxLjk4IDAgMyBDLTIuNjI1IDUuMDQzIC0yLjYyNSA1LjA0MyAtNiA3LjE4OCBDLTYuNTcyIDcuNTU2IC03LjE0NSA3LjkyNCAtNy43MzQgOC4zMDMgQy05LjE1IDkuMjExIC0xMC41NzQgMTAuMTA3IC0xMiAxMSBDLTEyIDEwLjAxIC0xMiA5LjAyIC0xMiA4IEMtOS4zNzUgNS45NTcgLTkuMzc1IDUuOTU3IC02IDMuODEyIEMtNS40MjggMy40NDQgLTQuODU1IDMuMDc2IC00LjI2NiAyLjY5NyBDLTIuODUgMS43ODkgLTEuNDI2IDAuODkzIDAgMCBaICIgZmlsbD0iI0Y4QkZCRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzc3LDY2KSIvPg0KPHBhdGggZD0iTTAgMCBDMC45OSAwLjMzIDEuOTggMC42NiAzIDEgQzEuNzYgMi4zMjIgMC41MDcgMy42MzIgLTAuNzUgNC45MzggQy0xLjQ0NiA1LjY2OCAtMi4xNDIgNi4zOTkgLTIuODU5IDcuMTUyIEMtNS4wMDYgOS4wMDUgLTYuMjM1IDkuNjA4IC05IDEwIEMtOC4wNjQgOC44OTQgLTcuMTI2IDcuNzkxIC02LjE4OCA2LjY4OCBDLTUuNjY1IDYuMDczIC01LjE0MyA1LjQ1OCAtNC42MDUgNC44MjQgQy0zLjEyOCAzLjE0NiAtMS42IDEuNTYxIDAgMCBaICIgZmlsbD0iI0ExNEY1OCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTI5LDQyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMC45OSAxLjMyIDEuOTggMiAzIEMxLjEyNSA1LjY4OCAxLjEyNSA1LjY4OCAwIDggQy0yLjM3NSA3LjgxMiAtMi4zNzUgNy44MTIgLTUgNyBDLTYuMzEyIDQuNDM4IC02LjMxMiA0LjQzOCAtNyAyIEMtNSAzIC0zIDQgLTEgNSBDLTAuNjcgMy4zNSAtMC4zNCAxLjcgMCAwIFogIiBmaWxsPSIjQkU4NjkyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2OSwyNzcpIi8+DQo8cGF0aCBkPSJNMCAwIEM2IDYgNiA2IDYuMDYyIDkuMDYyIEM2LjA0MiAxMC4wMzIgNi4wMjEgMTEuMDAxIDYgMTIgQzUuNjcgMTIgNS4zNCAxMiA1IDEyIEM0LjY3IDEwLjM1IDQuMzQgOC43IDQgNyBDMi4zNSA3LjMzIDAuNyA3LjY2IC0xIDggQy0wLjY3IDUuMzYgLTAuMzQgMi43MiAwIDAgWiAiIGZpbGw9IiNCNjZBNzgiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgzLDI2MikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuNzYzIDAuNTIzIDUuMzI2IDEuMTA5IDggMiBDOCA0Ljk3IDggNy45NCA4IDExIEM3LjY3IDEwLjAxIDcuMzQgOS4wMiA3IDggQzQuNDM4IDYuODEyIDQuNDM4IDYuODEyIDIgNiBDMi42MzkgNS44NzYgMy4yNzkgNS43NTIgMy45MzggNS42MjUgQzQuNjE4IDUuNDE5IDUuMjk5IDUuMjEyIDYgNSBDNi4zMyA0LjM0IDYuNjYgMy42OCA3IDMgQzYuMDMxIDIuODc2IDUuMDYxIDIuNzUyIDQuMDYyIDIuNjI1IEMzLjA1MiAyLjQxOSAyLjA0MSAyLjIxMiAxIDIgQzAuNjcgMS4zNCAwLjM0IDAuNjggMCAwIFogIiBmaWxsPSIjRDZCNEI4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3MzcsMjU0KSIvPg0KPHBhdGggZD0iTTAgMCBDMC45OSAwLjMzIDEuOTggMC42NiAzIDEgQzIuMjE0IDIuMzE2IDEuNDIxIDMuNjI4IDAuNjI1IDQuOTM4IEMwLjE4NCA1LjY2OCAtMC4yNTcgNi4zOTkgLTAuNzExIDcuMTUyIEMtMiA5IC0yIDkgLTQgMTAgQy00IDcuNjkgLTQgNS4zOCAtNCAzIEMtMy42NyAzLjE2NSAtMy42NyAzLjE2NSAtMiA0IEMtMS4zNCAyLjY4IC0wLjY4IDEuMzYgMCAwIFogIiBmaWxsPSIjRTc5MjlDIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4OTEsMjQ2KSIvPg0KPHBhdGggZD0iTTAgMCBDLTAuMzMgMS42NSAtMC42NiAzLjMgLTEgNSBDLTYuNzUgNC4yNSAtNi43NSA0LjI1IC05IDIgQy0zLjM3NSAwIC0zLjM3NSAwIDAgMCBaICIgZmlsbD0iI0VEQ0JDQiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNzQ4LDI0NSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuNjYgMCAxLjMyIDAgMiAwIEMyIDIuNjQgMiA1LjI4IDIgOCBDMC42OCA4LjMzIC0wLjY0IDguNjYgLTIgOSBDLTQuMTI1IDQuMzc1IC00LjEyNSA0LjM3NSAtMyAxIEMtMi4zNCAyLjMyIC0xLjY4IDMuNjQgLTEgNSBDLTAuNjcgMy4zNSAtMC4zNCAxLjcgMCAwIFogIiBmaWxsPSIjRTA4ODk3IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3MiwyNDIpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjY1IDAuMzMgMy4zIDAuNjYgNSAxIEM0LjY4OCAyLjkzOCA0LjY4OCAyLjkzOCA0IDUgQzMuMDEgNS4zMyAyLjAyIDUuNjYgMSA2IEMwLjM0IDUuNjcgLTAuMzIgNS4zNCAtMSA1IEMtMC42NyAzLjM1IC0wLjM0IDEuNyAwIDAgWiAiIGZpbGw9IiNFQUIwQjEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDEzMSwyMjIpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMC4zMyAwLjk5IC0wLjY2IDEuOTggLTEgMyBDLTQuMyAzLjY2IC03LjYgNC4zMiAtMTEgNSBDLTEwLjY3IDQuMDEgLTEwLjM0IDMuMDIgLTEwIDIgQy02LjM5NiAwLjQ3OCAtMy45NDggMCAwIDAgWiAiIGZpbGw9IiNCRTY4NzMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDgxOCw1NykiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMyLjY5OCA2Ljc5NCAwLjkyMyAxMi4zODUgLTEgMTkgQy0xLjMzIDE5IC0xLjY2IDE5IC0yIDE5IEMtMi4yNSAxMi4zNDkgLTEuNzQgNi40MyAwIDAgWiAiIGZpbGw9IiNCMjVENjMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDQ1NSw1NTYpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjgyNSAwLjMzIDAuODI1IDAuMzMgNSAyIEM1IDIuNjYgNSAzLjMyIDUgNCBDMy42OCA0LjMzIDIuMzYgNC42NiAxIDUgQzAuNjcgNi42NSAwLjM0IDguMyAwIDEwIEMtMC4zMyAxMCAtMC42NiAxMCAtMSAxMCBDLTEuMDI3IDguNTIxIC0xLjA0NiA3LjA0MiAtMS4wNjIgNS41NjIgQy0xLjA3NCA0LjczOSAtMS4wODYgMy45MTUgLTEuMDk4IDMuMDY2IEMtMSAxIC0xIDEgMCAwIFogIiBmaWxsPSIjQ0Q4QjhGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg4MSwyNDEpIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjg5MiAwLjAzNiAxLjc4NCAwLjA3MiAyLjcwMyAwLjEwOSBDMy4wNDEgMC4xMzMgMy4wNDEgMC4xMzMgNC43NSAwLjI1IEM0LjQyIDAuOTEgNC4wOSAxLjU3IDMuNzUgMi4yNSBDMC44MDkgMi44ODMgMC44MDkgMi44ODMgLTIuODEyIDMuMzc1IEMtNC4wMSAzLjU0MyAtNS4yMDggMy43MSAtNi40NDEgMy44ODMgQy03LjM2OCA0LjAwNCAtOC4yOTUgNC4xMjUgLTkuMjUgNC4yNSBDLTYuMjU2IDAuNjk2IC00LjY0NyAtMC4yNDUgMCAwIFogIiBmaWxsPSIjRTc4Qzk5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MDAuMjUsMTkxLjc1KSIvPg0KPHBhdGggZD0iTTAgMCBDNi40MTYgNC45MTUgNi40MTYgNC45MTUgNyA5IEM3LjY2IDkuMzMgOC4zMiA5LjY2IDkgMTAgQzguMDEgMTAuMzMgNy4wMiAxMC42NiA2IDExIEM1LjM4MSAxMC4wMzEgNC43NjMgOS4wNjEgNC4xMjUgOC4wNjIgQzIgNSAyIDUgMCA0IEMwIDIuNjggMCAxLjM2IDAgMCBaICIgZmlsbD0iI0YzQTRBRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjEsMTcwKSIvPg0KPHBhdGggZD0iTTAgMCBDMS41MDggMS4zMDkgMS41MDggMS4zMDkgMyAzIEMyLjg3NSA2LjA2MiAyLjg3NSA2LjA2MiAyIDkgQzEuNTA1IDkuMzMgMS41MDUgOS4zMyAtMSAxMSBDLTIuMzE2IDguMzY3IC0xLjc0OCA3LjE5OCAtMS4wNjIgNC4zNzUgQy0wLjg2OCAzLjU1OCAtMC42NzMgMi43NCAtMC40NzMgMS44OTggQy0wLjM5NSAxLjU4NSAtMC4zOTUgMS41ODUgMCAwIFogIiBmaWxsPSIjREFCNkI1IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzNDIsMTU3KSIvPg0KPHBhdGggZD0iTTAgMCBDMi4zNzUgMSAyLjM3NSAxIDQgMiBDNCAyLjY2IDQgMy4zMiA0IDQgQzIuNTYyIDMuODg1IDEuMTI0IDMuNzU4IC0wLjMxMiAzLjYyNSBDLTEuMTEzIDMuNTU1IC0xLjkxNCAzLjQ4NiAtMi43MzggMy40MTQgQy01IDMgLTUgMyAtOCAxIEMtNS4yMiAtMC4zOSAtMy4wODEgLTAuMTg1IDAgMCBaICIgZmlsbD0iI0YwQjBCMSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNDU1LDEyMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIuODczIDIuNzIgNC40OTMgNS4zMDcgNiA5IEM1LjY4OCAxMS4zNzUgNS42ODggMTEuMzc1IDUgMTMgQzEuNDMgOS4yNjggMC44OTEgNC45MDUgMCAwIFogIiBmaWxsPSIjQzM2RDc5IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MzIsOTgpIi8+DQo8cGF0aCBkPSJNMCAwIEM0Ljc2NiAxLjQwMiA3Ljk1OSA0LjE1NCAxMSA4IEMxMSA4LjY2IDExIDkuMzIgMTEgMTAgQzcuODEzIDguNTk3IDUuNjc4IDYuOTIyIDMuMjUgNC40MzggQzIuNjM2IDMuODE3IDIuMDIzIDMuMTk3IDEuMzkxIDIuNTU5IEMwIDEgMCAxIDAgMCBaICIgZmlsbD0iI0I2ODU4QiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoOTIxLDY5KSIvPg0KPHBhdGggZD0iTTAgMCBDNC4yMzQgMS4zMTEgOC4wNzQgMi45NDQgMTIgNSBDMTEuMDEgNS42NiAxMC4wMiA2LjMyIDkgNyBDNS43IDUuMzUgMi40IDMuNyAtMSAyIEMtMC42NyAxLjM0IC0wLjM0IDAuNjggMCAwIFogIiBmaWxsPSIjQzE5Mjk4IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxODIsNTApIi8+DQo8cGF0aCBkPSJNMCAwIEMwLjY2IDAuMzMgMS4zMiAwLjY2IDIgMSBDMS41NTIgMi45ODEgMS4wOTEgNC45NiAwLjYyNSA2LjkzOCBDMC4zNyA4LjA0IDAuMTE1IDkuMTQyIC0wLjE0OCAxMC4yNzcgQy0wLjQyOSAxMS4xNzYgLTAuNzEgMTIuMDc0IC0xIDEzIEMtMS4zMyAxMy4xNjUgLTEuMzMgMTMuMTY1IC0zIDE0IEMtMi41ODggOS4wMjkgLTIuMjA0IDQuNTU1IDAgMCBaICIgZmlsbD0iI0E3N0Y4MCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTY0LDMzMikiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuMzMgMCAwLjY2IDAgMSAwIEMxIDQuOTUgMSA5LjkgMSAxNSBDMC4wMSAxNS4zMyAtMC45OCAxNS42NiAtMiAxNiBDLTIuMDQzIDE0LjMzNCAtMi4wNDEgMTIuNjY2IC0yIDExIEMtMS42NyAxMC42NyAtMS4zNCAxMC4zNCAtMSAxMCBDLTAuNzY3IDguMzE4IC0wLjU4NyA2LjYyOSAtMC40MzggNC45MzggQy0wLjM1NCA0LjAxOCAtMC4yNyAzLjA5OSAtMC4xODQgMi4xNTIgQy0wLjEyMyAxLjQ0MiAtMC4wNjIgMC43MzIgMCAwIFogIiBmaWxsPSIjQzI4RTk2IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg5MjMsMjQzKSIvPg0KPHBhdGggZD0iTTAgMCBDMS45OCAwIDMuOTYgMCA2IDAgQzQuNzQ5IDMuNzU0IDMuNDM1IDQuMjQxIDAgNiBDLTAuNjYgNiAtMS4zMiA2IC0yIDYgQy0yLjMzIDYuNjYgLTIuNjYgNy4zMiAtMyA4IEMtMy4zMyA3LjAxIC0zLjY2IDYuMDIgLTQgNSBDLTIuMzUgNC4wMSAtMC43IDMuMDIgMSAyIEMwLjY3IDEuMzQgMC4zNCAwLjY4IDAgMCBaICIgZmlsbD0iI0I1NjQ2RSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoODcwLDIwOSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAuOTkgMC42NiAxLjk4IDEuMzIgMyAyIEMyLjY3IDMuNjUgMi4zNCA1LjMgMiA3IEMtMC42NCA3IC0zLjI4IDcgLTYgNyBDLTUuNjcgNi4zNCAtNS4zNCA1LjY4IC01IDUgQy0zLjAyIDUgLTEuMDQgNSAxIDUgQzAuMzQgMy42OCAtMC4zMiAyLjM2IC0xIDEgQy0wLjY3IDAuNjcgLTAuMzQgMC4zNCAwIDAgWiAiIGZpbGw9IiNCMjY0NkQiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExMSwyMDYpIi8+DQo8cGF0aCBkPSJNMCAwIEMtMy43MzcgMi40OTEgLTUuNzQ1IDIuMjA3IC0xMC4xODggMi4xMjUgQy0xMS40NiAyLjEwNyAtMTIuNzMyIDIuMDg5IC0xNC4wNDMgMi4wNyBDLTE0LjUzMSAyLjA1OSAtMTQuNTMxIDIuMDU5IC0xNyAyIEMtMTcuMzMgMS4zNCAtMTcuNjYgMC42OCAtMTggMCBDLTExLjc2OCAtMS4wMzkgLTYuMjUzIC0wLjgzMyAwIDAgWiAiIGZpbGw9IiNCMjVFNjciIHRyYW5zZm9ybT0idHJhbnNsYXRlKDYwNCwxMTEpIi8+DQo8cGF0aCBkPSJNMCAwIEMxLjA3OCAwLjEwMiAyLjE1NSAwLjIwNCAzLjI2NiAwLjMwOSBDNC4wODUgMC4zOTIgNC45MDUgMC40NzYgNS43NSAwLjU2MiBDNS43NSAwLjg5MiA1Ljc1IDEuMjIyIDUuNzUgMS41NjIgQzMuNDYgMS43ODQgMS4xNjggMS45ODkgLTEuMTI1IDIuMTg4IEMtMS43NjMgMi4yNDYgLTEuNzYzIDIuMjQ2IC00Ljk5MiAyLjUzOSBDLTYuMDY3IDIuNTQ3IC03LjE0MiAyLjU1NSAtOC4yNSAyLjU2MiBDLTguOTEgMS45MDMgLTkuNTcgMS4yNDMgLTEwLjI1IDAuNTYyIEMtNi43IC0wLjYwMSAtMy42OTIgLTAuMzYxIDAgMCBaICIgZmlsbD0iI0VBQTZBOCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTY5LjI1LDEwOS40Mzc1KSIvPg0KPHBhdGggZD0iTTAgMCBDNC4zMTQgMC40NzkgNi4xNjYgMS43NDYgOSA1IEM4LjY3IDUuNjYgOC4zNCA2LjMyIDggNyBDMi4zMzggNC41MzggMi4zMzggNC41MzggMC42MjUgMS44MTIgQzAuNDE5IDEuMjE0IDAuMjEyIDAuNjE2IDAgMCBaICIgZmlsbD0iI0VGRDBDRiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjc1LDIyNSkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzEuODM5IDEuMTE2IDMuNjcxIDIuMjQzIDUuNSAzLjM3NSBDNi41MjEgNC4wMDEgNy41NDIgNC42MjggOC41OTQgNS4yNzMgQzkuMzg4IDUuODQzIDEwLjE4MiA2LjQxMyAxMSA3IEMxMSA3LjY2IDExIDguMzIgMTEgOSBDNi4zMjkgNy40NDMgMi45MTMgNC45MTYgLTEgMiBDLTAuNjcgMS4zNCAtMC4zNCAwLjY4IDAgMCBaICIgZmlsbD0iI0Y3REZEQyIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNjc3LDIxOCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzAgMC42NiAwIDEuMzIgMCAyIEMtMy45NiAzLjMyIC03LjkyIDQuNjQgLTEyIDYgQy0xMi4zMyA1LjM0IC0xMi42NiA0LjY4IC0xMyA0IEMtNC43MzggLTAuNTkyIC00LjczOCAtMC41OTIgMCAwIFogIiBmaWxsPSIjRTBDM0M0IiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMjAsMjE4KSIvPg0KPHBhdGggZD0iTTAgMCBDMC40NDcgMC4zODcgMC44OTUgMC43NzMgMS4zNTUgMS4xNzIgQzQuODUyIDQuMTg0IDguMzc0IDcuMTQzIDEyIDEwIEMxMS42NyAxMC42NiAxMS4zNCAxMS4zMiAxMSAxMiBDMTAuNDU3IDExLjUwNiA5LjkxNSAxMS4wMTMgOS4zNTUgMTAuNTA0IEM4LjY0IDkuODYzIDcuOTI1IDkuMjIzIDcuMTg4IDguNTYyIEM2LjQ4IDcuOTI0IDUuNzcyIDcuMjg2IDUuMDQzIDYuNjI5IEMzIDUgMyA1IDAgNCBDMCAyLjY4IDAgMS4zNiAwIDAgWiAiIGZpbGw9IiNFN0MyQzUiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDY1NiwxOTgpIi8+DQo8cGF0aCBkPSIiIGZpbGw9IiNFNkRGRTAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDAsMCkiLz4NCjxwYXRoIGQ9Ik0wIDAgQzIgMSAyIDEgMiAxIFogIiBmaWxsPSIjRUVFMERGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3MTUsMjQxKSIvPg0KPHBhdGggZD0iIiBmaWxsPSIjRTZFMERGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLDApIi8+DQo8cGF0aCBkPSIiIGZpbGw9IiNFNkUwREYiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDAsMCkiLz4NCjxwYXRoIGQ9IiIgZmlsbD0iI0U1RTJFMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMCwwKSIvPg0KPHBhdGggZD0iIiBmaWxsPSIjRUZFMURGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLDApIi8+DQo8cGF0aCBkPSIiIGZpbGw9IiNFNkUwRTEiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDAsMCkiLz4NCjxwYXRoIGQ9IiIgZmlsbD0iI0U1RTFFMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMCwwKSIvPg0KPHBhdGggZD0iIiBmaWxsPSIjRTVFMERGIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLDApIi8+DQo8L3N2Zz4NCg==';

const ICONS = {
  core: { vb: '0 0 24 24', body: '<path d="M12 2.8 20.2 7.4v9.2L12 21.2 3.8 16.6V7.4Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/> <path d="M7.4 9.2c1.4-1 2.9-1.5 4.6-1.5M12 16.3c1.7 0 3.2-.5 4.6-1.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity=".5"/> <circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>' },
  bnwo: { vb: '0 0 24 24', body: '<path d="M12 2.8C9.4 6.1 4.7 8.8 4.7 12.7c0 2.8 2.1 4.8 4.7 4.8 1.1 0 2.1-.4 2.7-1-.4 1.7-1.3 3.1-2.7 4.1h5.2c-1.4-1-2.3-2.4-2.7-4.1.6.6 1.6 1 2.7 1 2.6 0 4.7-2 4.7-4.8 0-3.9-4.7-6.6-7.3-9.9Z" fill="currentColor" stroke="none"/>' },
  insect: { vb: '0 0 500 654', body: '<path fill="currentColor" fill-rule="evenodd" d="M397.50,1.00 398.00,0.50 400.50,1.00 400.00,1.50ZM100.50,2.00 107.00,1.50 118.00,4.50 119.00,3.50 135.00,8.50 158.00,20.50 178.00,35.50 194.50,52.00 212.50,77.00 224.50,100.00 236.00,134.50 265.50,134.00 276.50,101.00 289.50,76.00 305.50,54.00 329.00,30.50 344.00,19.50 365.00,8.50 381.00,3.50 396.50,2.00 388.00,3.50 372.00,9.50 352.00,20.50 339.00,30.50 318.50,51.00 300.50,76.00 284.50,109.00 275.50,137.00 275.50,139.00 286.50,150.00 291.50,161.00 292.50,172.00 286.00,185.50 271.00,176.50 258.00,172.50 238.00,173.50 229.00,176.50 215.00,184.50 209.50,174.00 209.50,163.00 215.50,149.00 226.50,138.00 213.50,101.00 196.50,69.00 182.50,50.00 155.00,24.50 144.00,17.50 123.00,7.50ZM51.50,102.00 57.00,102.50 64.00,111.50 80.00,124.50 108.00,139.50 115.50,142.00 126.50,192.00 126.50,198.00 129.50,210.00 132.00,212.50 192.50,238.00 180.00,265.50 149.00,244.50 132.00,230.50 116.50,215.00 111.50,201.00 107.50,178.00 106.50,151.00 81.00,139.50 62.00,126.50 48.50,112.00 47.50,105.00ZM444.50,102.00 450.00,101.50 453.50,105.00 453.50,110.00 450.50,115.00 432.00,132.50 411.00,145.50 397.50,151.00 386.50,209.00 381.50,219.00 363.00,237.50 343.00,252.50 322.00,265.50 308.50,239.00 369.50,212.00 373.50,201.00 386.50,144.00 419.00,126.50 428.00,119.50ZM246.50,185.00 256.00,184.50 267.00,187.50 279.00,194.50 289.50,205.00 298.50,220.00 301.50,230.00 298.50,236.00 291.00,243.50 284.00,247.50 264.00,252.50 235.00,252.50 217.00,246.50 203.50,236.00 200.50,230.00 200.50,225.00 210.50,206.00 223.00,193.50 237.00,186.50ZM202.50,253.00 214.00,259.50 225.00,263.50 245.00,266.50 257.00,266.50 276.00,263.50 292.00,257.50 298.00,253.50 298.50,255.00 288.50,274.00 280.00,282.50 270.00,288.50 261.00,291.50 245.00,292.50 229.00,287.50 223.00,283.50 209.50,269.00ZM307.50,264.00 310.50,268.00 314.50,280.00 323.50,318.00 323.50,325.00 327.50,344.00 331.50,393.00 330.50,455.00 327.50,488.00 321.00,522.50 305.50,501.00 294.50,479.00 284.50,452.00 275.50,417.00 267.50,356.00 266.50,303.00 279.00,297.50 289.00,290.50 302.50,275.00ZM192.50,265.00 194.50,266.00 201.50,279.00 211.00,289.50 226.00,299.50 236.50,303.00 236.50,321.00 233.50,368.00 229.50,390.00 229.50,398.00 219.50,443.00 206.50,479.00 194.50,503.00 181.00,523.50 173.50,489.00 169.50,454.00 168.50,393.00 173.50,340.00 177.50,317.00 181.50,304.00 182.50,295.00ZM169.50,288.00 172.00,287.50 172.50,291.00 167.50,308.00 165.50,322.00 145.00,322.50 124.00,325.50 116.50,335.00 73.00,404.50 69.00,406.50 49.00,406.50 28.00,412.50 9.00,421.50 4.00,421.50 2.50,420.00 0.50,416.00 1.50,413.00 8.00,407.50 21.00,401.50 45.00,394.50 67.00,393.50 93.50,333.00 100.50,322.00 114.00,308.50 123.00,302.50 154.00,291.50ZM328.50,288.00 341.00,289.50 361.00,295.50 380.00,304.50 390.00,311.50 400.50,322.00 408.50,334.00 434.50,391.00 460.00,393.50 481.00,400.50 496.00,408.50 499.50,412.00 500.50,416.00 498.50,420.00 493.00,421.50 480.00,414.50 456.00,406.50 443.00,404.50 428.00,404.50 395.50,351.00 377.00,324.50 337.00,322.50 335.50,321.00 334.50,311.00ZM248.50,305.00 254.50,305.00 254.50,344.00 256.50,375.00 260.50,396.00 260.50,404.00 265.50,424.00 264.50,425.00 273.50,458.00 282.50,482.00 293.50,504.00 304.50,520.00 318.50,535.00 314.50,551.00 304.50,579.00 291.50,606.00 277.50,628.00 252.00,653.50 249.00,653.50 231.50,637.00 214.50,613.00 205.50,596.00 195.50,572.00 184.50,536.00 199.50,517.00 217.50,485.00 224.50,468.00 235.50,433.00 244.50,384.00 247.50,349.00ZM154.50,386.00 157.50,386.00 157.50,424.00 137.00,432.50 122.00,436.50 116.50,440.00 102.50,476.00 87.50,509.00 87.50,512.00 82.50,521.00 56.00,530.50 40.00,540.50 26.00,552.50 20.00,551.50 17.50,549.00 17.50,543.00 35.00,528.50 50.00,519.50 76.50,510.00 88.50,458.00 99.50,432.00 113.00,416.50ZM343.50,386.00 353.00,390.50 372.00,403.50 396.50,423.00 404.50,436.00 412.50,458.00 421.50,494.00 423.50,509.00 446.00,516.50 469.00,529.50 483.50,543.00 484.50,548.00 481.00,552.50 474.00,551.50 461.00,540.50 447.00,531.50 416.50,519.00 391.50,460.00 384.50,440.00 377.00,435.50 374.00,435.50 344.50,424.00Z"/>' },
  monster_rbq: { vb: '0 0 24 24', body: '<path d="M12 3.2c-2.6 0-4.6 1.7-4.6 4 0 1.4.8 2.6 1.8 3.6-2.4.7-4.5 2.5-5 5.2-.3 1.5.5 2.8 1.8 2.8 1.4 0 2-1.4 2.5-2.6.5-1.1 1-1.9 1.7-2.2-.3 1.8-.5 4.2.5 5.9.5.8 2.1.8 2.6 0 1-1.7.8-4.1.5-5.9.7.3 1.2 1.1 1.7 2.2.5 1.2 1.1 2.6 2.5 2.6 1.3 0 2.1-1.3 1.8-2.8-.5-2.7-2.6-4.5-5-5.2 1-1 1.8-2.2 1.8-3.6 0-2.3-2-4-4.6-4Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10.4" cy="7" r=".9" fill="currentColor"/><circle cx="13.6" cy="7" r=".9" fill="currentColor"/><path d="M9.6 10.2c1.4.8 3.4.8 4.8 0" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' },
  dog: { vb: '0 0 500 500', body: '<path fill="currentColor" fill-rule="evenodd" d="M207.50,114.00 209.00,113.50 209.50,115.00 204.50,129.00 216.00,135.50 227.50,149.00 231.50,157.00 235.50,171.00 236.50,188.00 234.50,201.00 227.50,216.00 216.00,225.50 210.00,227.50 203.00,227.50 196.00,225.50 188.00,220.50 181.50,214.00 174.50,203.00 168.50,184.00 168.50,161.00 172.50,148.00 179.50,137.00 197.00,119.50ZM291.50,114.00 293.00,113.50 305.00,120.50 324.50,141.00 329.50,150.00 332.50,161.00 332.50,184.00 326.50,203.00 318.50,215.00 312.00,221.50 299.00,227.50 285.00,225.50 275.50,218.00 267.50,204.00 264.50,188.00 265.50,171.00 269.50,157.00 273.50,149.00 285.00,135.50 296.50,129.00ZM129.50,192.00 131.00,191.50 131.50,193.00 128.50,206.00 141.00,210.50 150.50,219.00 158.50,232.00 164.50,253.00 164.50,264.00 159.50,280.00 152.00,288.50 142.00,292.50 137.00,292.50 126.00,288.50 113.50,277.00 106.50,265.00 101.50,248.00 101.50,233.00 104.50,222.00 118.50,201.00ZM369.50,192.00 374.00,193.50 382.50,201.00 387.50,210.00 394.50,218.00 399.50,233.00 399.50,248.00 394.50,265.00 387.50,277.00 375.00,288.50 368.00,291.50 359.00,292.50 349.00,288.50 341.50,280.00 337.50,269.00 336.50,254.00 341.50,234.00 347.50,223.00 360.00,210.50 372.50,206.00ZM246.50,250.00 254.00,249.50 262.00,251.50 272.00,257.50 295.00,283.50 323.00,300.50 337.50,315.00 345.50,329.00 350.50,348.00 349.50,365.00 346.50,374.00 339.00,383.50 331.00,387.50 320.00,387.50 307.00,381.50 299.00,374.50 287.00,367.50 280.00,368.50 264.00,378.50 256.00,381.50 242.00,380.50 218.00,367.50 209.00,369.50 191.00,383.50 181.00,387.50 170.00,387.50 165.00,385.50 158.50,380.00 151.50,365.00 150.50,347.00 155.50,329.00 163.50,315.00 172.00,305.50 181.00,298.50 206.00,283.50 217.50,272.00 224.50,262.00 233.00,254.50Z"/>' },
  horse: { vb: '0 0 500 500', body: '<path fill="currentColor" fill-rule="evenodd" d="M75.50,32.00 81.00,32.50 145.00,59.50 151.50,65.00 153.50,69.00 153.50,74.00 132.50,137.00 124.50,173.00 120.50,201.00 120.50,249.00 125.50,276.00 133.50,298.00 148.50,322.00 160.00,334.50 171.00,343.50 201.00,359.50 217.00,364.50 239.00,368.50 269.00,367.50 288.00,363.50 305.00,357.50 324.00,347.50 341.00,334.50 352.50,322.00 361.50,309.00 371.50,288.00 378.50,262.00 381.50,232.00 380.50,203.00 371.50,149.00 362.50,116.00 347.50,74.00 347.50,69.00 354.00,60.50 415.00,35.50 417.00,33.50 425.00,31.50 429.00,32.50 434.50,37.00 444.50,59.00 445.50,70.00 440.00,76.50 434.00,78.50 430.50,82.00 429.50,86.00 444.50,121.00 456.50,159.00 462.50,185.00 466.50,208.00 465.50,209.00 467.50,217.00 469.50,245.00 467.50,285.00 460.50,320.00 453.50,340.00 442.50,363.00 419.50,395.00 396.00,417.50 364.00,439.50 342.00,450.50 314.00,460.50 298.00,464.50 270.00,468.50 230.00,468.50 203.00,464.50 177.00,457.50 137.00,439.50 105.00,417.50 76.50,389.00 58.50,363.00 44.50,332.00 36.50,304.00 31.50,261.00 33.50,217.00 41.50,171.00 57.50,118.00 71.50,86.00 70.50,82.00 68.00,79.50 61.00,76.50 56.50,72.00 55.50,61.00 65.50,38.00 70.00,33.50ZM83.50,164.00 86.00,163.50 87.00,164.50 89.00,164.50 91.00,165.50 94.50,169.00 95.50,171.00 95.50,179.00 94.50,181.00 91.00,184.50 89.00,184.50 88.00,185.50 82.00,185.50 78.00,182.50 77.00,182.50 76.50,181.00 74.50,179.00 74.50,171.00 75.50,169.00 80.00,164.50ZM414.50,164.00 417.00,163.50 418.00,164.50 420.00,164.50 422.00,165.50 425.50,169.00 426.50,171.00 426.50,178.00 424.50,182.00 420.00,185.50 412.00,185.50 410.00,184.50 406.50,181.00 405.50,179.00 405.50,171.00 406.50,169.00 410.00,165.50ZM73.50,230.00 76.00,229.50 77.00,230.50 79.00,230.50 81.00,232.50 82.00,232.50 85.50,237.00 85.50,244.00 84.50,246.00 82.50,248.00 82.00,249.50 78.00,251.50 71.00,251.50 69.00,250.50 65.50,247.00 64.50,245.00 64.50,243.00 63.50,242.00 63.50,240.00 64.50,239.00 64.50,237.00 65.50,235.00 70.00,230.50ZM424.50,230.00 426.00,229.50 427.00,230.50 430.00,230.50 432.00,231.50 435.50,235.00 436.50,237.00 436.50,240.00 437.50,241.00 436.50,242.00 436.50,245.00 435.50,247.00 432.00,250.50 430.00,251.50 423.00,251.50 419.00,249.50 415.50,244.00 415.50,238.00 416.50,237.00 416.50,235.00 420.00,231.50ZM84.50,296.00 85.00,295.50 90.00,295.50 94.00,297.50 97.50,301.00 98.50,303.00 98.50,310.00 97.50,312.00 94.00,315.50 90.00,317.50 85.00,317.50 81.00,315.50 78.50,313.00 77.50,311.00 77.50,309.00 76.50,308.00 76.50,305.00 77.50,304.00 77.50,302.00 78.50,300.00 81.00,297.50ZM410.50,296.00 411.00,295.50 416.00,295.50 420.00,297.50 422.50,300.00 423.50,302.00 423.50,304.00 424.50,305.00 424.50,308.00 423.50,309.00 423.50,311.00 422.50,313.00 420.00,315.50 416.00,317.50 411.00,317.50 410.00,316.50 408.00,316.50 403.50,312.00 402.50,310.00 402.50,303.00 403.50,301.00 408.00,296.50ZM120.50,353.00 124.00,352.50 125.00,353.50 127.00,353.50 132.50,359.00 132.50,361.00 133.50,362.00 133.50,365.00 132.50,366.00 132.50,368.00 131.50,370.00 128.00,373.50 126.00,374.50 119.00,374.50 117.00,373.50 112.50,369.00 111.50,367.00 111.50,361.00 112.50,360.00 112.50,358.00 118.00,353.50ZM376.50,353.00 380.00,352.50 381.00,353.50 383.00,353.50 385.00,354.50 388.50,358.00 388.50,360.00 389.50,361.00 389.50,367.00 388.50,369.00 384.00,373.50 382.00,374.50 375.00,374.50 373.00,373.50 369.50,370.00 367.50,366.00 367.50,362.00 368.50,361.00 368.50,359.00 373.00,354.50Z"/>' },
  magic: { vb: '0 0 24 24', body: '<path d="m12 2.6 2.1 5.6 5.9.5-4.5 3.9 1.4 5.8-4.9-3.1-4.9 3.1 1.4-5.8L4 8.7l5.9-.5Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="12" cy="11.5" r="1.8" fill="currentColor"/>' },
  dragon: { vb: '0 0 24 24', body: '<path d="M5 17c1.5-4.5 4.2-8.2 7.4-10.2 1.7-1.1 4.2-1 5.6.3-1.4.4-2.5 1.3-3.1 2.7 1.9-.2 3.5.7 4.4 2.2-1.8.2-3.4 1.2-4.2 2.8l2.1 2.9H5Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>' },
  pig: { vb: '0 0 24 24', body: '<ellipse cx="12" cy="13" rx="6.5" ry="5" fill="none" stroke="currentColor" stroke-width="1.5"/><ellipse cx="12" cy="14" rx="2.6" ry="1.8" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="11" cy="14" r=".6" fill="currentColor"/><circle cx="13" cy="14" r=".6" fill="currentColor"/><path d="M7.5 9.2 6.2 6.5l3 1.4M16.5 9.2l1.3-2.7-3 1.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' },
  curse: { vb: '0 0 24 24', body: '<circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8.5 8.5 15.5 15.5M15.5 8.5 8.5 15.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' },
};
ICONS.monster = ICONS.monster_rbq;
ICONS.monster_meat = ICONS.monster_rbq;
ICONS.magical_girl = ICONS.magic;
ICONS.dragon_wife = ICONS.dragon;
ICONS.pig_wife = ICONS.pig;
ICONS.dark_curse = ICONS.curse;

const esc = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const obj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const arr = (value) => (Array.isArray(value) ? value : []);
const listOf = (value) => (Array.isArray(value) ? value.filter((x) => x != null && x !== '') : []);

function uniqBy(value, key) {
  const seen = new Set();
  return arr(value).filter((item) => {
    const k = String(key(item) ?? '');
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function oneDecimal(value) {
  const n = num(value);
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function icon(name, size = 24) {
  const item = ICONS[name] || ICONS.core;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${item.vb}" width="${size}" height="${size}" aria-hidden="true" focusable="false">${item.body}</svg>`;
}

function themeMeta(state, id) {
  if (!id || id === 'core') {
    return {
      名称: '自由漫游（无主推）', 图标: 'core', 状态: '自由模式', 阶段: '', 称号: '',
      主进度标签: '探索度', 主进度: 0, 副进度标签: '自由度', 副进度: 0,
      简介: '不绑定任何主推主题线的纯沙盒漫游；仅在触发事件后按需显现对应路线。',
    };
  }
  return state.系统?.主题线?.[id] || {
    名称: id,
    图标: id === 'monster_rbq' ? 'monster' : (ICONS[id] ? id : 'core'),
    状态: '暂停',
    阶段: '',
    称号: '',
    主进度标签: '进度',
    主进度: 0,
    副进度标签: '副进度',
    副进度: 0,
    简介: '',
  };
}

function themeDisplayName(meta, fallback) {
  return meta?.名称 || fallback;
}

function launcherThemeId(state) {
  const active = Array.isArray(state.系统?.激活主题线) ? state.系统.激活主题线.filter(Boolean) : [];
  const primary = state.系统?.主推主题;
  if (primary && active.includes(primary)) return primary;
  return active[0] || 'core';
}

function bar(label, value, max = 100, tone = 'gold', customText = null) {
  const pct = Math.max(0, Math.min(100, (num(value) / (max || 100)) * 100));
  const head = label || customText != null
    ? `<div class="hq-bar-head"><span>${esc(label)}</span><b>${esc(customText ?? (value ?? 0))}</b></div>`
    : '';
  return `<div class="hq-bar">${head}<div class="hq-track"><i class="hq-tone-${esc(tone)}" style="width:${pct}%"></i></div></div>`;
}

function kv(label, value) {
  return `<div class="hq-kv"><span>${esc(label)}</span><b>${esc(value ?? '未记录')}</b></div>`;
}

function renderDualIcon(primaryName, secondaryName, size = 24) {
  return `<span class="hq-dual-icon">${icon(primaryName, size)}<i class="hq-dual-sub">${icon(secondaryName, Math.max(11, Math.round(size * 0.46)))}</i></span>`;
}

let activeCollapsedSections = null;

function setCollapsedSections(set) {
  activeCollapsedSections = set instanceof Set ? set : null;
}

function section(title, body, extra = '', sectionId = null) {
  const sid = String(sectionId || title || 'sec');
  const collapsed = Boolean(activeCollapsedSections && activeCollapsedSections.has(sid));
  return `<section class="hq-section ${collapsed ? 'is-collapsed' : ''}" data-section-box="${esc(sid)}"><div class="hq-section-head"><h3>${esc(title)}</h3><div class="hq-section-tools">${extra}<button class="hq-collapse-btn" type="button" data-action="toggle-section" data-section="${esc(sid)}" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? '▸ 展开' : '▾ 收起'}</button></div></div><div class="hq-section-body" ${collapsed ? 'hidden' : ''}>${body}</div></section>`;
}

function pill(text, tone = '') {
  return `<span class="hq-pill ${tone ? `hq-pill-${tone}` : ''}">${esc(text)}</span>`;
}

function findBagItem(state, name) {
  return arr(state.系统?.商店?.背包).find((item) => String(item.名称 || '') === String(name || ''));
}

function isWorn(item) {
  return /已佩戴|已穿戴|已插入|穿戴中|正在使用/.test(String(item?.状态 || ''));
}

return { THEME_ORDER, THEME_GROUP, THEME_ACCENT, ICONS, UTERUS_ART, esc, num, obj, arr, listOf, uniqBy, oneDecimal, icon, renderDualIcon, themeMeta, themeDisplayName, launcherThemeId, setCollapsedSections, bar, kv, section, pill, findBagItem, isWorn };
})();

// ---- lib/ui/pages/role-body-perspective.js ----
const { renderRole, renderBody, renderPerspective, renderUterus, renderClothes } = (() => {






function renderRole(state, ui) {
  const h = state.宿主 || {};
  const p = h.性格 || {};
  const d = h.身体?.身体数据 || {};
  const bm = computeBodyMetrics(d, h.身体?.子宫);
  const fengping = h.社交?.风评?.表世界?.总体评价 || h.关系?.风评?.社交 || h.关系?.风评?.家庭 || '风评未记录';
  const stamina = Math.max(0, Math.min(100, num(h.体力 ?? 60)));
  const mana = Math.max(0, Math.min(100, num(h.魔力 ?? 0)));
  const power = obj(h.战力);
  const basePower = num(power.基础强度 ?? 60);
  const burstCharge = Math.max(0, Math.min(100, num(power.爆发充能 ?? 0)));
  const posture = power.战斗姿态 || '非战斗';
  const world = obj(state.世界);
  const enc = obj(world.当前遭遇);
  const stageEng = obj(world.剧情引擎);
  const cheat = Boolean(state.系统?.作弊模式);
  const diceEnabled = state.系统?.开启骰子检定 !== false;
  const diceMode = ui?.diceMode || 'self_control';
  const lastRoll = ui?.lastDiceRoll;
  const fMode = normalizeFantasyMode(world.幻想模式);
  const eroticInfo = describeWorldEroticLevel(world.色情值 ?? 15);
  const manaLabel = fMode !== '关闭' ? '魔力' : '魔力 / 精力';
  const career = obj(h.职业状态);
  const anchorState = ANCHOR_STATES.includes(career.当前锚点状态) ? career.当前锚点状态 : '日常';

  const encounterHtml = enc.激活
    ? `<div class="hq-encounter-card">
        <div class="hq-encounter-head">
          <div><b>当前遭遇 · ${esc(enc.名称 || '未知敌对目标')}</b><small>威胁 Lv.${esc(enc.威胁等级 || 1)}</small></div>
          <div class="hq-c1-controls">
            ${(listOf(enc.核心主题)).map((t) => pill(t, 'rose')).join('')}
            <button class="hq-btn hq-btn-xs" data-action="encounter-end">结束遭遇</button>
          </div>
        </div>
        <div class="hq-grid-2">
          ${bar('敌方韧性', enc.敌方韧性 ?? 100, 100, 'rose', `${enc.敌方韧性 ?? 100} / 100`)}
          ${bar('脱困进度', enc.脱困进度 ?? 0, 100, 'jade', `${enc.脱困进度 ?? 0} / 100`)}
        </div>
        ${enc.备注 ? `<p class="hq-note">${esc(enc.备注)}</p>` : ''}
      </div>`
    : `<div class="hq-encounter-idle">
        <span class="hq-note">当前无激活遭遇战/受制状态（AI 战斗补记或手动调试时自动展开）。</span>
        <button class="hq-btn hq-btn-xs" data-action="encounter-start-demo">开启遭遇调试</button>
      </div>`;

  const diceParamsHtml = diceMode === 'self_control'
    ? `<div class="hq-form-grid">
        <label>检定难度 DC<select data-field="dice-dc"><option value="10" ${Number(ui?.diceDc) === 10 ? 'selected' : ''}>DC 10（轻度撩拨）</option><option value="13" ${Number(ui?.diceDc || 13) === 13 ? 'selected' : ''}>DC 13（日常危机）</option><option value="16" ${Number(ui?.diceDc) === 16 ? 'selected' : ''}>DC 16（极端压迫）</option></select></label>
        <label>内压负荷 (1–5)<input data-field="dice-pressure" type="number" min="1" max="5" value="${esc(ui?.dicePressure ?? 2)}"></label>
        <label>命中性癖等级 (0–5)<input data-field="dice-fetish-lv" type="number" min="0" max="5" value="${esc(ui?.diceFetishLv ?? 1)}"></label>
        <label>情景备注<input data-field="dice-note" placeholder="例：茶水间被问到衣领/跳蛋突然震动" value="${esc(ui?.diceNote || '')}"></label>
      </div>`
    : (diceMode === 'combat'
      ? `<div class="hq-form-grid">
          <label>敌方目标名称<input data-field="dice-target" placeholder="例：异界触手体" value="${esc(ui?.diceTarget || enc.名称 || '敌方目标')}"></label>
          <label>威胁等级 (1–3)<select data-field="dice-threat">${[1, 2, 3].map((v) => `<option value="${v}" ${Number(ui?.diceThreat || enc.威胁等级 || 1) === v ? 'selected' : ''}>Lv.${v}（DC ${12 + (v - 1) * 4}）</option>`).join('')}</select></label>
          <label>行动说明<input data-field="dice-note" placeholder="例：蓄力突刺 / 闪避束缚" value="${esc(ui?.diceNote || '')}"></label>
        </div>`
      : `<div class="hq-form-grid">
          <label>束缚压力 (1–3)<select data-field="dice-threat">${[1, 2, 3].map((v) => `<option value="${v}" ${Number(ui?.diceThreat || enc.威胁等级 || 1) === v ? 'selected' : ''}>Lv.${v}（DC ${11 + v * 2}）</option>`).join('')}</select></label>
          <label>脱困动作备注<input data-field="dice-note" placeholder="例：趁对方换手时挣脱脚铐" value="${esc(ui?.diceNote || '')}"></label>
        </div>`);

  const diceResultHtml = lastRoll
    ? `<div class="hq-dice-result">
        <div class="hq-dice-result-head">
          <span class="hq-dice-badge">1d20 = ${esc(lastRoll.d20)}</span>
          <b>总值 ${esc(lastRoll.total)} vs DC ${esc(lastRoll.dc)}</b>
          ${pill(lastRoll.tier, /大成功|压制|关键突破/.test(lastRoll.tier) ? 'ok' : (/彻底失守|压回/.test(lastRoll.tier) ? 'rose' : 'gold'))}
        </div>
        <p class="hq-desc">${esc(lastRoll.summary)}</p>
        <div class="hq-c1-controls">
          <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="dice-push-deck">写入指令舱</button>
          <button class="hq-btn hq-btn-xs" data-action="dice-fill">填入输入框</button>
        </div>
      </div>`
    : '<p class="hq-muted">尚未掷骰；点击下方按钮进行本地真随机 1d20 判定（由插件代算，AI 不进行加减演算）。</p>';

  return `
    <div class="hq-hero">
      <div>
        <div class="hq-eyebrow">HOST PROFILE / ${esc(h.性别 || '未记录')} · ${esc(h.种族 || '人类')}</div>
        <h2>${esc(h.姓名 || '未命名宿主')}</h2>
        <p>${esc(h.年龄 || '?')} 岁 · ${esc(h.身份 || '身份未记录')} · ${esc(fengping)}</p>
        <div class="hq-pill-row" style="margin-top:5px">
          <button class="hq-btn hq-btn-xs" data-action="tab" data-tab="system">剧情阶段：${esc(stageEng.当前阶段 || '和平日常')}${stageEng.锁死当前阶段 ? ' 🔒已锁' : ''}</button>
          <button class="hq-btn hq-btn-xs" data-action="tab" data-tab="settings">幻想:${esc(fMode)} · 色情:${eroticInfo.value}(${esc(eroticInfo.label)})</button>
        </div>
      </div>
      <div class="hq-level"><b>Lv.${esc(h.等级 ?? '?')}</b><span>${esc(h.积分 ?? 0)} 积分</span></div>
    </div>
    <div class="hq-stat-cards">
      <article class="hq-stat-card"><div class="hq-stat-head"><span>善恶值</span><b>${esc(p.善恶值 ?? 50)}</b></div>${bar('', p.善恶值 ?? 50, 100, 'jade')}<small class="hq-axis-hint">原则底线与处事倾向</small><p>${esc(p.善恶描述 || '未记录')}</p></article>
      <article class="hq-stat-card"><div class="hq-stat-head"><span>淫乱度</span><b>${esc(p.淫乱度 ?? 0)}</b></div>${bar('', p.淫乱度 ?? 0, 100, 'rose')}<small class="hq-axis-hint">纯爱索求/高潮可升，不误加堕落</small><p>${esc(p.淫乱描述 || '未记录')}</p></article>
      <article class="hq-stat-card"><div class="hq-stat-head"><span>堕落度</span><b>${esc(p.堕落度 ?? 0)}</b></div>${bar('', p.堕落度 ?? 0, 100, 'violet')}<small class="hq-axis-hint">仅背德/羞耻破防/异种顺从时上升</small><p>${esc(p.堕落描述 || '未记录')}</p></article>
    </div>
    <p class="hq-quote">${esc(p.综合描述 || '还没有形成完整的性格判断。')}</p>
    ${section('软职业与当前状态锚点（§5）', `<div class="hq-career-box">
      <div class="hq-grid-3">
        ${kv('表侧职业', career.表侧职业 || h.身份 || '未记录')}
        ${kv('里侧职业', career.里侧职业 || '尚无里身份')}
        ${kv('职业阶段', career.职业阶段 || '初始期')}
      </div>
      <div class="hq-c1-controls" style="margin-top:6px">
        <span class="hq-note">当前状态锚点（联动性癖三态切片）：</span>
        ${ANCHOR_STATES.map((st) => `<button class="hq-btn hq-btn-xs ${anchorState === st ? 'hq-btn-primary' : ''}" data-action="role-set-anchor" data-anchor="${esc(st)}">${esc(st)}</button>`).join('')}
      </div>
    </div>`, `<span class="hq-note">轻量标识，不做 RPG 攻防堆数</span>`)}
    ${section('战斗属性与遭遇 HUD', `<div class="hq-hud-grid">
      <div class="hq-hud-card ${stamina < 30 ? 'hq-danger-warn' : ''}">
        <div class="hq-hud-head"><span>体力</span><b>${stamina} / 100${stamina < 30 ? ' · 力竭破绽' : ''}</b></div>
        ${bar('', stamina, 100, stamina < 30 ? 'rose' : 'jade')}
        ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="role-stat-delta" data-field="体力" data-delta="-15">-15</button><button class="hq-btn hq-btn-xs" data-action="role-stat-delta" data-field="体力" data-delta="15">+15</button></div>` : ''}
      </div>
      <div class="hq-hud-card">
        <div class="hq-hud-head"><span>${esc(manaLabel)}</span><b>${mana} / 100</b></div>
        ${bar('', mana, 100, 'violet')}
        ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="role-stat-delta" data-field="魔力" data-delta="-15">-15</button><button class="hq-btn hq-btn-xs" data-action="role-stat-delta" data-field="魔力" data-delta="15">+15</button></div>` : ''}
      </div>
      <div class="hq-hud-card">
        <div class="hq-hud-head"><span>战斗爆发充能</span><b>${burstCharge}%</b></div>
        ${bar('', burstCharge, 100, 'gold')}
        <div class="hq-hud-meta"><span>基础战力 <b>${esc(basePower)}</b></span>${pill(posture, posture === '力尽受制' || posture === '劣势' ? 'rose' : (posture === '交锋中' ? 'gold' : 'muted'))}</div>
      </div>
    </div>
    ${(cheat || enc.激活) ? `<div class="hq-c1-controls" style="margin-top:6px"><span class="hq-note">姿态切换：</span>${COMBAT_POSTURES.map((st) => `<button class="hq-btn hq-btn-xs ${posture === st ? 'hq-btn-primary' : ''}" data-action="role-set-posture" data-posture="${esc(st)}">${esc(st)}</button>`).join('')}</div>` : ''}
    ${encounterHtml}`, `<span class="hq-note">体力&lt;30 自动触发力竭破绽减值</span>`)}
    ${section('本地 1d20 全场景检定器', diceEnabled
      ? `<div class="hq-dice-box">
          <div class="hq-segmented" style="margin-bottom:8px">
            <button class="${diceMode === 'combat' ? 'active' : ''}" data-action="dice-mode" data-mode="combat">幻想交锋</button>
            <button class="${diceMode === 'escape' ? 'active' : ''}" data-action="dice-mode" data-mode="escape">脱困拔河</button>
            <button class="${diceMode === 'self_control' ? 'active' : ''}" data-action="dice-mode" data-mode="self_control">现代自控 C10</button>
          </div>
          ${diceParamsHtml}
          <div class="hq-c1-controls" style="margin:6px 0"><button class="hq-btn hq-btn-primary" data-action="dice-roll">🎲 掷 1d20 检定</button></div>
          ${diceResultHtml}
        </div>`
      : `<div class="hq-sync-box"><b>当前为纯叙事模式（已关闭本地骰子检定）</b><p>需要开启 1d20 战斗/自控随机检定，可前往「设置」页开启。</p><button class="hq-btn hq-btn-xs" data-action="tab" data-tab="settings" style="margin-top:6px">前往设置开启</button></div>`, `<span class="hq-note">${diceEnabled ? '本地真随机 · 零 LLM 算术出错' : '纯叙事无骰子'}</span>`)}
    ${section('基本信息', `<div class="hq-grid-2">
      ${kv('时间', state.世界?.时间)}${kv('地点', state.世界?.地点)}
      ${kv('环境', state.世界?.环境)}${kv('身份 / 种族', `${h.身份 || '未记'} · ${h.种族 || '人类'}`)}
      ${kv('外貌', h.外貌)}${kv('体力 / 魔力 / 精神', `${stamina} / ${mana} / ${h.精神 ?? 45}`)}
      ${kv('体格摘要', [bm.height && `${bm.height} cm`, bm.weight && `${oneDecimal(bm.weight)} kg`, bm.cup].filter(Boolean).join(' · '))}
      ${kv('当前任务', `${state.系统?.主线任务?.编号 || ''} ${state.系统?.主线任务?.标题 || '无'}`)}
    </div>${h.体质细节 ? `<p class="hq-note" style="margin-top:5px">体质细节：${esc(h.体质细节)}</p>` : ''}`, `<span class="hq-note">身体变化与部位概览已归并至「肉体」页</span>`)}
    ${section('内心', `<p class="hq-prose">${esc(h.内心 || '她没有把现在的自己说出口。')}</p>`)}
    <div class="hq-actions"><button class="hq-btn hq-btn-primary" data-action="open-wizard">建立开局档案</button><button class="hq-btn" data-action="open-sync">让 AI 补记状态</button></div>
  `;
}

function renderPartBlock(label, data, cheat) {
  const d = obj(data);
  const dev = num(d.开发度);
  const tags = listOf(d.标签);
  const controls = cheat
    ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="body-part-delta" data-part="${esc(label)}" data-delta="-5">-5</button><button class="hq-btn hq-btn-xs" data-action="body-part-delta" data-part="${esc(label)}" data-delta="5">+5</button></div>`
    : '';
  return `<article class="hq-part">
    <div class="hq-part-head"><b>${esc(label)}</b><span>${dev} / 100</span></div>
    ${bar('开发度', dev, 100, 'rose')}
    <p>${esc(d.描述 || '未开发')}</p>
    ${tags.length ? `<div class="hq-pill-row">${tags.map((x) => pill(x, 'rose')).join('')}</div>` : ''}
    ${controls}
  </article>`;
}

function renderUterus(state) {
  const b = state.宿主?.身体 || {};
  const u = obj(b.子宫);
  if (!Object.keys(u).length) return section('子宫', '<p class="hq-muted">尚未记录子宫状态。</p>');
  const cap = num(u.容量) || 500;
  const cur = num(u.当前内容量);
  const pct = Math.max(0, Math.min(100, Math.round((cur / cap) * 100)));
  const weight = num(u.内容物重量);
  const contents = arr(u.内容物);
  const liquids = arr(u.液体);
  const bm = computeBodyMetrics(b.身体数据, u);
  const stage = u.阶段 || u.状态 || '当前状态';
  const liquid = obj(liquids[0]);
  const fillColor = /^#[0-9a-f]{3,8}$/i.test(String(u.图形?.液体色 || '')) ? u.图形?.液体色 : '#c97a95';
  const layers = arr(u.图层).length
    ? arr(u.图层)
    : contents.map((x, i) => ({ 名称: x.名称, 数量: x.数量 || x.体积, 说明: x.状态, 类型: ['dot', 'oval', 'larva', 'embryo'][i % 4] }));
  const statusRows = [
    ['怀孕', obj(u.怀孕), (x) => [x.状态, x.孕周 ? `孕 ${x.孕周} 周` : '', x.胎数 ? `胎数 ${x.胎数}` : '', x.胎动 && `胎动 ${x.胎动}`, x.备注].filter(Boolean).join(' · ')],
    ['卵巢', obj(u.卵巢), (x) => x.描述 || x.状态 || '未记录'],
    ['子宫口', obj(u.子宫口), (x) => [x.状态, x.开合, x.描述].filter(Boolean).join(' · ')],
    ['内壁', obj(u.内壁), (x) => [x.状态, x.附着, x.描述].filter(Boolean).join(' · ')],
  ];
  const statusLabels = [['怀孕', 'PREGNANCY'], ['卵巢', 'OVARY'], ['子宫口', 'CERVIX'], ['内壁', 'INNER WALL']];
  return section('子宫', `<div class="hq-uterus-v2" style="--uterus-fill:${esc(fillColor)}">
    <div class="hq-uterus-top">
      <div class="hq-uterus-figure">
        <img src="${UTERUS_ART}" alt="子宫正面解剖图" loading="lazy">
        <span class="hq-uterus-percent">${pct}<small>%</small></span>
        <span class="hq-uterus-figure-note">${esc(stage)}</span>
      </div>
      <div class="hq-uterus-readout">
        <div>
          <div class="hq-uterus-kicker">CONTENT LOAD</div>
          <div class="hq-uterus-load">${cur}<small>/ ${cap} ml</small></div>
          <div class="hq-track"><i class="hq-tone-rose" style="width:${pct}%"></i></div>
        </div>
        <div class="hq-uterus-rows">
          ${kv('内容物重量', `${oneDecimal(weight)} kg`)}
          ${kv('填充色', liquid.颜色 || (u.图形?.液体色 ? '已记录' : '未记录'))}
          ${kv('液体', liquid.名称 ? `${liquid.名称}${liquid.容量 ? ` ${liquid.容量}` : ''}` : '未记录')}
          ${kv('开发度', `${u.开发度 ?? 0} / 100`)}
        </div>
        <div class="hq-pill-row">${pill(stage, 'rose')}${u.怀孕?.状态 ? pill(u.怀孕.状态, 'muted') : ''}</div>
      </div>
    </div>
    <div class="hq-uterus-layers">
      <div class="hq-uterus-layers-head"><span>CONTENT LAYERS / 视觉图层</span><b>${layers.length} 层</b></div>
      <div class="hq-pill-row">${layers.length ? layers.map((x) => `<span class="hq-layer-chip hq-layer-${esc(x.类型 || 'dot')}"><i></i>${esc(x.名称 || '内容物')}${x.数量 ? ` <em>${esc(x.数量)}</em>` : ''}${x.说明 ? ` <small>${esc(x.说明)}</small>` : ''}</span>`).join('') : '<span class="hq-muted">当前没有内容物图层</span>'}</div>
    </div>
    <div class="hq-uterus-status">${statusRows.map(([label, data, text], i) => `<div><span>${statusLabels[i][0]} ${statusLabels[i][1]}</span><b>${esc(data.状态 || '未记录')}</b><p>${esc(text(data) || '未记录')}</p></div>`).join('')}</div>
    <p class="hq-desc hq-uterus-desc">${esc(u.描述 || '未记录')}</p>
    <div class="hq-uterus-impact"><span>身体影响</span><b>体重 +${oneDecimal(bm.contentWeight)} kg</b><b>腹围 +${oneDecimal(bm.tempAbdomen)} cm</b></div>
  </div>`, `<span class="hq-note">${cur} / ${cap} ml · 内容物 ${oneDecimal(weight)} kg</span>`);
}

function renderFluidsSection(state) {
  const fluids = obj(state.宿主?.身体?.体液);
  const fluidBlock = (label, value, fallbackMax) => {
    const f = obj(value);
    const current = num(f.当前);
    const max = num(f.上限) || fallbackMax || 1;
    return `<article class="hq-fluid"><div class="hq-fluid-head"><b>${esc(label)}</b><span>${current} / ${max} ${esc(f.单位 || 'ml')}</span></div>${bar('容量', current, max, 'gold')}<p>${esc(f.描述 || '未记录')}</p></article>`;
  };
  return section(
    '体液与排泄',
    `<div class="hq-fluids">${fluidBlock('奶水', fluids.奶水, 80)}${fluidBlock('膀胱', fluids.膀胱, 500)}${fluidBlock('肠道', fluids.肠道, 2000)}</div>`,
    `<span class="hq-note">与子宫透视共用当前身体生理状态</span>`,
  );
}

function renderBody(state, ui) {
  const b = state.宿主?.身体 || {};
  const data = b.身体数据 || {};
  const parts = b.部位 || {};
  const hair = b.毛发 || {};
  const overview = b.概览 || {};
  const overviewLabels = ['表情', '头部', '躯干', '左手', '右手', '下体', '左腿', '右腿'];
  const cheat = Boolean(state.系统?.作弊模式);
  const bm = computeBodyMetrics(data, b.子宫);
  const changeLog = arr(data.变化来源);
  const weightNote = bm.hasBase
    ? `基础 ${oneDecimal(bm.baseWeight)} + 改造 ${oneDecimal(bm.modWeight)} + 内容物 ${oneDecimal(bm.contentWeight)} kg`
    : '';
  const bodyMetricCard = (label, value, unit, note = '') => `<div class="hq-metric"><span>${esc(label)}</span><b>${esc(value ?? '未记录')}<small>${esc(unit)}</small></b>${note ? `<em>${esc(note)}</em>` : ''}</div>`;
  const hairBlock = (label, value, cap) => {
    const f = obj(value);
    return `<article class="hq-fluid"><div class="hq-fluid-head"><b>${esc(label)}</b><span>${esc(f.状态 || '未记录')}</span></div>${bar('长度', f.长度 ?? 0, cap, 'jade')}<p>${esc(f.描述 || '未记录')}</p></article>`;
  };
  const anomaly = b.异常状态;
  const anomalyHtml = Array.isArray(anomaly) && anomaly.length
    ? anomaly.map((x) => `<div class="hq-record"><b>${esc(x.名称 || x.类型 || '异常')}</b><span>${esc([x.描述, x.持续, x.来源].filter(Boolean).join(' · '))}</span></div>`).join('')
    : '<p class="hq-muted">当前没有异常状态</p>';
  const tattooRows = (list, kind) => arr(list).map((x) => `<div class="hq-record"><b>${esc(x.部位 || '未记录部位')} · ${esc(x.图案 || kind)}</b><span>${esc([x.描述, x.状态].filter(Boolean).join(' · ') || '未记录')}</span></div>`).join('');
  const changeRows = arr(b.改造).map((x) => `<div class="hq-record"><b>${esc(x.类型 || '改造')} · ${esc(x.部位 || '')}</b><span>${esc([x.名称, x.描述, x.状态].filter(Boolean).join(' · ') || '未记录')}</span></div>`).join('');
  const hypnoList = arr(b.催眠);
  const addHypnoForm = ui?.addingHypno
    ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>催眠阶层<select data-field="hypno-new-tier">${HYPNOSIS_TIERS.map((t) => `<option ${ui?.newHypnoTier === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
          <label>词条名<input data-field="hypno-new-name" placeholder="例：打响指脱力暗示" value="${esc(ui?.newHypnoName || '')}"></label>
          <label>催眠媒介<input data-field="hypno-new-medium" placeholder="例：怀表节拍 / 香薰" value="${esc(ui?.newHypnoMedium || '')}"></label>
          <label>激发口令<input data-field="hypno-new-trigger" placeholder="例：乖孩子，看着镜头" value="${esc(ui?.newHypnoTrigger || '')}"></label>
          <label>暗示强度 (0–100)<input data-field="hypno-new-strength" type="number" min="0" max="100" value="${esc(ui?.newHypnoStrength ?? 40)}"></label>
          <label>持续 / 有效期<input data-field="hypno-new-duration" placeholder="例：48小时 / 常驻" value="${esc(ui?.newHypnoDuration || '48小时')}"></label>
        </div>
        <label class="hq-field"><span>常识改写 / 核心指令内容</span><textarea data-field="hypno-new-content" rows="2" placeholder="详细写明触发后的生理或认知改写表现…">${esc(ui?.newHypnoContent || '')}</textarea></label>
        <label class="hq-field"><span>解除 / 反制条件</span><input data-field="hypno-new-release" placeholder="例：冷水洗脸 / 主人解除口令" value="${esc(ui?.newHypnoRelease || '')}"></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="hypno-add-save">保存催眠词条</button><button class="hq-btn hq-btn-xs" data-action="hypno-toggle-add">取消</button></div>
      </div>`
    : '';
  const hypnoCards = hypnoList.map((x, idx) => {
    const hid = x.id || `hyp-${idx}`;
    const editing = ui?.editingHypnoId === hid;
    const tier = x.层级 || '低阶';
    const tierTone = tier === '高阶' ? 'rose' : (tier === '中阶' ? 'violet' : 'ok');
    return `<article class="hq-hypno-card" data-hypno="${esc(hid)}">
      <div class="hq-hypno-head">
        <div>${pill(tier, tierTone)}<b>${esc(x.词条名 || x.类型 || '催眠词条')}</b></div>
        <div class="hq-c1-controls">
          <span class="hq-note">强度 ${esc(x.强度 ?? 0)}</span>
          <button class="hq-btn hq-btn-xs" data-action="hypno-edit-toggle" data-id="${esc(hid)}">${editing ? '收起' : '编辑'}</button>
          <button class="hq-btn hq-btn-xs hq-btn-danger" data-action="hypno-delete" data-id="${esc(hid)}">解除/删除</button>
        </div>
      </div>
      ${bar('深化强度', x.强度 ?? 0, 100, tier === '高阶' ? 'rose' : 'violet')}
      <div class="hq-grid-2" style="margin-top:4px">
        ${kv('媒介', x.媒介 || '未指定')}
        ${kv('激发口令', x.激发口令 || '无特定口令')}
        ${kv('持续状态', x.持续 || '常驻')}
        ${kv('解除条件', x.解除条件 || '需针对性反制')}
      </div>
      <p class="hq-desc">${esc(x.内容 || x.描述 || '无详细内容')}</p>
      ${editing ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>层级<select data-field="hypno-edit-tier">${HYPNOSIS_TIERS.map((t) => `<option ${(ui?.editHypnoTier ?? tier) === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
          <label>强度<input data-field="hypno-edit-strength" type="number" min="0" max="100" value="${esc(ui?.editHypnoStrength ?? x.强度 ?? 30)}"></label>
          <label>媒介<input data-field="hypno-edit-medium" value="${esc(ui?.editHypnoMedium ?? x.媒介 ?? '')}"></label>
          <label>激发口令<input data-field="hypno-edit-trigger" value="${esc(ui?.editHypnoTrigger ?? x.激发口令 ?? '')}"></label>
        </div>
        <label class="hq-field"><span>常识改写 / 内容</span><textarea data-field="hypno-edit-content" rows="2">${esc(ui?.editHypnoContent ?? x.内容 ?? '')}</textarea></label>
        <label class="hq-field"><span>解除条件</span><input data-field="hypno-edit-release" value="${esc(ui?.editHypnoRelease ?? x.解除条件 ?? '')}"></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="hypno-save" data-id="${esc(hid)}">保存修改</button></div>
      </div>` : ''}
    </article>`;
  }).join('');

  const sensitivity = num(b.敏感度);
  return `
    ${section('身体变化与敏感度', `<div class="hq-body-change-box">
      <div class="hq-body-sens">
        ${bar('全身敏感度', sensitivity, 100, 'rose', `${sensitivity} / 100`)}
        ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="body-sens-delta" data-delta="-5">-5</button><button class="hq-btn hq-btn-xs" data-action="body-sens-delta" data-delta="5">+5</button></div>` : ''}
      </div>
      <div class="hq-sync-box"><b>近期身体变化</b><p>${esc(b.身体变化 || '暂无明显变化记录。')}</p></div>
      <div class="hq-grid-2">${overviewLabels.map((label) => kv(label, overview[label] || '未记录')).join('')}</div>
    </div>`, `<span class="hq-note">已从「角色」页迁入统一管理</span>`)}
    ${section('身体数据', `<div class="hq-metrics">
      ${bodyMetricCard('身高', bm.height, 'cm')}
      ${bodyMetricCard('体重', oneDecimal(bm.weight), 'kg', weightNote)}
      ${bodyMetricCard('罩杯', bm.cup, '', bm.hasBase ? `基础 ${bm.baseCup || '未记录'} +${bm.cupDelta}` : '')}
      ${bodyMetricCard('胸围', bm.bust, 'cm', bm.hasBase ? `基础 ${bm.baseBust} +${num(data.修正?.胸围)}` : '')}
      ${bodyMetricCard('腰围', bm.waist, 'cm')}
      ${bodyMetricCard('臀围', bm.hip, 'cm')}
      ${bodyMetricCard('腹围', bm.abdomen, 'cm', bm.hasBase ? `基础 ${bm.baseAbdomen} +内容物 ${bm.tempAbdomen}` : '')}
      ${bodyMetricCard('体型', data.体型 || '未记录', '')}
    </div>
    <div class="hq-grid-3 hq-body-meta">${kv('性器官', data.性器官)}${kv('腹部', data.腹部)}${kv('内容物影响', bm.hasBase ? `体重 +${oneDecimal(bm.contentWeight)} kg · 腹围 +${oneDecimal(bm.tempAbdomen)} cm` : '未记录')}</div>
    <p class="hq-desc">${esc(data.描述 || '未记录')}</p>
    ${changeLog.length ? `<details class="hq-change-log" open><summary>身体数据变化来源 · ${changeLog.length}</summary>${changeLog.map((x) => `<div class="hq-change-row"><span>${esc(x.时间 || '')} · ${esc(x.部位 || '')}</span>${pill(x.类型 || '变化', x.类型 === '临时' ? 'muted' : 'rose')}<p>${esc([x.变化, x.原因].filter(Boolean).join(' · '))}</p></div>`).join('')}</details>` : ''}`, `<span class="hq-note">当前值 = 基础 + 改造 + 内容物</span>`)}
    ${section('部位开发', `<div class="hq-parts">${BODY_PART_SPECS.map((spec) => {
      if (spec.kind === 'labia') {
        const d = parts.阴唇 || {};
        return `<article class="hq-part"><div class="hq-part-head"><b>阴唇</b><span>${esc(d.主形态 || '未记录')} · ${esc(d.闭合度 ?? 0)} / 100</span></div>${bar('闭合度', d.闭合度 ?? 0, 100, 'rose')}<p>${esc(d.描述 || '未开发')}</p>${listOf(d.标签).length ? `<div class="hq-pill-row">${listOf(d.标签).map((x) => pill(x, 'rose')).join('')}</div>` : ''}</article>`;
      }
      return renderPartBlock(spec.label, parts[spec.key], cheat);
    }).join('')}</div>`, `<span class="hq-note">${cheat ? '作弊模式：可直接加减开发度' : '子宫与体液已迁入「透视图」分页'}</span>`)}
    ${section('毛发', `<div class="hq-fluids">${hairBlock('阴毛', hair.阴毛, 10)}${hairBlock('腋毛', hair.腋毛, 5)}${hairBlock('肛毛', hair.肛毛, 3)}</div>`, `<span class="hq-note">长度 cm</span>`)}
    ${section('异常状态', anomalyHtml)}
    ${section('纹身', tattooRows(b.纹身, '纹身') || '<p class="hq-muted">没有纹身</p>')}
    ${section('烙印', tattooRows(b.烙印, '烙印') || '<p class="hq-muted">没有烙印</p>')}
    ${section('改造', changeRows || '<p class="hq-muted">没有改造记录</p>')}
    ${section('催眠状态（C12 三阶催眠显示区）', `<p class="hq-note">按《通用三阶催眠规则 C12》记录当前生效的【低阶 / 中阶 / 高阶】暗示与常识改写；注：泌乳诱导属于生理改造/体液机制，不归入催眠区。</p>
      ${addHypnoForm}
      <div class="hq-hypno-list">${hypnoCards || '<p class="hq-muted">当前未处于任何催眠暗示影响下。</p>'}</div>`, `<button class="hq-btn hq-btn-xs" data-action="hypno-toggle-add">${ui?.addingHypno ? '收起' : '+ 新增催眠词条'}</button><span class="hq-note">共 ${hypnoList.length} 条</span>`)}
  `;
}

function renderPerspective(state, ui) {
  const snap = derivePerspectiveSnapshot(state, ui?.perspectivePose);
  const snapV1 = buildPerspectiveSnapshotV1(state, {
    chatId: ui?.store?.chatId || 'preview',
    revision: Math.max(1, ui?.store?.revision || 1),
    revisionOrigin: 'store',
    capturedAt: '1970-01-01T00:00:00.000Z',
  });
  const spread = 24 + snap.t * 36 + (snap.hyperT || 0) * 24;
  const canalHalf = 4 + snap.gateOpen * 16;
  const fillY = 128 - snap.t * 62;
  const showLiquid = ui?.perspectiveView?.showLiquid !== false;
  const hostStatus = ui?.perspectiveHost?.getStatus?.() || {
    mounted: false,
    backend: 'svg-fallback',
    projectName: '内置示例正面模型',
    packSource: 'default',
    isDefaultDemo: true,
    vertexCount: 0,
    triangleCount: 0,
    degradedReason: null,
    lastError: '',
  };
  const backendLabel = hostStatus.backend === 'webgl'
    ? 'WebGL 运行中'
    : (hostStatus.backend === 'canvas2d' ? '2D 画布兼容模式' : '静态 SVG 降级兜底');
  const sourceLabel = hostStatus.packSource === 'custom'
    ? `自定义：${hostStatus.customFileName || hostStatus.projectName}`
    : (hostStatus.isDefaultDemo ? `内置正面底模：${hostStatus.projectName}` : `打包资产：${hostStatus.projectName}`);

  const schematicSvg = `<svg viewBox="0 0 220 170" width="100%" height="170" aria-label="透视图占位示意">
    <defs>
      <clipPath id="hq-slot-cavity"><path d="M ${110 - spread} 46 Q 110 24 ${110 + spread} 46 Q ${116 + spread * 0.7} 98 ${110 + canalHalf} 128 L ${110 - canalHalf} 128 Q ${104 - spread * 0.7} 98 ${110 - spread} 46 Z"/></clipPath>
    </defs>
    <rect x="6" y="6" width="208" height="158" rx="10" fill="#09080c" stroke="rgba(201,162,39,.18)" stroke-dasharray="4 3"/>
    <path d="M ${110 - spread - 12} 42 Q 110 12 ${110 + spread + 12} 42 Q ${126 + spread * 0.7} 102 ${110 + canalHalf + 10} 148 L ${110 - canalHalf - 10} 148 Q ${94 - spread * 0.7} 102 ${110 - spread - 12} 42 Z" fill="rgba(217,138,164,.14)" stroke="rgba(217,138,164,.55)" stroke-width="1.6"/>
    ${showLiquid ? `<g clip-path="url(#hq-slot-cavity)"><rect x="30" y="${fillY.toFixed(1)}" width="160" height="110" fill="${esc(snap.fillColor)}" fill-opacity="0.58"/></g>` : ''}
    <path d="M ${110 - spread} 46 Q 110 24 ${110 + spread} 46 Q ${116 + spread * 0.7} 98 ${110 + canalHalf} 128 M ${110 - canalHalf} 128 Q ${104 - spread * 0.7} 98 ${110 - spread} 46" fill="none" stroke="#f0d5c8" stroke-width="1.4" stroke-dasharray="3 2"/>
    <line x1="${110 - canalHalf}" y1="128" x2="${110 + canalHalf}" y2="128" stroke="#ffe3a6" stroke-width="2" stroke-dasharray="3 2"/>
    <text x="14" y="22" fill="#9f917c" font-size="8">ASTRA RUNTIME FALLBACK (SVG)</text>
    <text x="14" y="156" fill="#d9b86a" font-size="8">t=${snap.t.toFixed(2)} · hyper=${(snap.hyperT || 0).toFixed(2)} · gate=${snap.gateOpen.toFixed(2)}</text>
  </svg>`;

  return `
    ${section('透视图动态渲染（Astra N1-P5）', `<div class="hq-perspective-slot">
      <div class="hq-perspective-canvas" data-slot="astra-perspective-canvas">
        ${schematicSvg}
      </div>
      <div class="hq-perspective-controls">
        <div class="hq-pill-row" data-role="astra-runtime-badge">
          ${pill(backendLabel, hostStatus.backend === 'webgl' ? 'ok' : (hostStatus.backend === 'canvas2d' ? 'rose' : 'muted'))}
          ${pill(`阶段 · ${snap.stage}`, 'rose')}
          ${pill(snap.isOverride ? '手动滑条试看' : '自动跟随子宫数据', snap.isOverride ? 'ok' : 'muted')}
        </div>
        <div class="hq-note" data-role="astra-runtime-meta">${esc(sourceLabel)}${hostStatus.triangleCount ? ` · ${hostStatus.vertexCount} 点 / ${hostStatus.triangleCount} 三角` : ''}${hostStatus.degradedReason ? ` · 降级：${esc(hostStatus.degradedReason)}` : ''}${hostStatus.lastError ? ` · 错误：${esc(hostStatus.lastError)}` : ''}</div>
        <label class="hq-slider-row"><span>扩张形变 t = <b data-role="perspective-val-t">${snap.t.toFixed(2)}</b></span><input type="range" min="0" max="1" step="0.01" value="${snap.t}" data-action="perspective-t"></label>
        <label class="hq-slider-row"><span>超限膨胀 hyperT = <b data-role="perspective-val-hyper-t">${(snap.hyperT || 0).toFixed(2)}</b></span><input type="range" min="0" max="1" step="0.01" value="${snap.hyperT || 0}" data-action="perspective-hyper-t"></label>
        <label class="hq-slider-row"><span>宫口开度 gate = <b data-role="perspective-val-gate">${snap.gateOpen.toFixed(2)}</b></span><input type="range" min="0" max="1" step="0.01" value="${snap.gateOpen}" data-action="perspective-gate"></label>
        <div class="hq-c1-controls">
          <button class="hq-btn hq-btn-xs" type="button" data-action="perspective-reset" ${snap.isOverride ? '' : 'disabled'}>恢复自动跟随数据</button>
          <button class="hq-btn hq-btn-xs" type="button" data-action="perspective-fit">聚焦居中</button>
          <label class="hq-check-inline"><input type="checkbox" data-action="perspective-toggle-liquid" ${showLiquid ? 'checked' : ''}><span>显示液层</span></label>
        </div>
        <div class="hq-c1-controls">
          <label class="hq-btn hq-btn-xs hq-file-btn">载入 Astra 资产包<input type="file" accept=".json,application/json" data-action="perspective-load-pack"></label>
          <button class="hq-btn hq-btn-xs" type="button" data-action="perspective-clear-pack" ${hostStatus.packSource === 'custom' ? '' : 'disabled'}>恢复内置底模</button>
        </div>
      </div>
    </div>`, `<span class="hq-note">支持滚轮/双指缩放与单指拖拽平移；本地视觉切换不改写角色状态</span>`)}
    ${section('实时快照驱动契约（PerspectiveSnapshot/1.0）', `<div class="hq-grid-2">
      ${kv('协议版本 / 来源', `${snapV1.interface_version} · ${snapV1.source.store}`)}${kv('自动推导 t / hyper / gate', `${snap.autoT} / ${snap.autoHyperT ?? 0} / ${snap.autoGateOpen}`)}
      ${kv('业务阶段 / 形状语义', `${snapV1.uterus.stage} / ${snapV1.uterus.shape_semantics}`)}${kv('液位比例 / 占腔比', `${snapV1.liquid.fill_ratio ?? '未记录'} / ${snapV1.uterus.occupancy_ratio ?? '未记录'}`)}
      ${kv('当前内容量', `${snap.currentMl} / ${snap.capacityMl} ml (${snap.loadPct}%)`)}${kv('子宫开发度', `${snap.development} / 100`)}
      ${kv('宫口状态', `${snap.cervixSummary} (${snapV1.cervix.opening_ratio ?? '未记录'})`)}${kv('内壁附着', snap.wallSummary)}
    </div>
    ${snapV1.missing_fields.length ? `<p class="hq-note" style="margin-top:6px">缺失字段标记（不补假零）：${snapV1.missing_fields.map((f) => pill(f, 'muted')).join(' ')}</p>` : ''}
    ${snapV1.contradictions.length ? `<div class="hq-error" style="margin-top:6px">检测到语义矛盾：${esc(snapV1.contradictions.map((c) => c.note || c.reason).join('；'))}</div>` : ''}
    <div class="hq-pill-row" style="margin-top:6px">${snap.layers.length ? snap.layers.map((x) => pill(`${x.名称}${x.数量 ? ` · ${x.数量}` : ''}`, 'rose')).join('') : pill('暂无内容物视觉图层', 'muted')}</div>
    <p class="hq-note" style="margin-top:6px">已在工作台画完自定义造型后，点顶部或网格第 4 步导出 <code>front-uterus-pack.json</code>，再点击上方「载入 Astra 资产包」即可直接热替换联调；无 WebGL 环境自动回退 2D/SVG。</p>`)}
    ${renderUterus(state)}
    ${renderFluidsSection(state)}
  `;
}

function renderClothes(state, specialRowsFn) {
  const c = state.宿主?.衣饰 || {};
  const bag = arr(state.系统?.商店?.背包);
  const bagByName = new Map(bag.map((item) => [String(item?.名称 || ''), item]));
  const piercings = obj(c.穿孔);
  const isPierced = (slot) => {
    const v = String(piercings[slot] || '').trim();
    return Boolean(v && v !== '无' && v !== '未记录');
  };
  const gearRows = (labels, data, category = '') => {
    const d = obj(data);
    return `<div class="hq-gear-grid">${labels.map((label) => {
      const value = d[label] || '未记录';
      const clickable = value && value !== '未记录' && value !== '无';
      const itemMeta = clickable ? bagByName.get(String(value)) : null;
      const stageBadge = itemMeta?.阶段 ? pill(itemMeta.阶段, 'gold') : '';
      const tagBadges = listOf(itemMeta?.词条标签).slice(0, 2).map((t) => pill(t, 'muted')).join('');
      const nippleLock = category === '玩具' && ((label === '左胸' && isPierced('左乳头')) || (label === '右胸' && isPierced('右乳头')))
        ? pill('🔒 乳孔联锁', 'rose')
        : '';
      return `<div class="hq-gear-row"><span>${esc(label)}</span><b>${clickable
        ? `<button class="hq-gear-value" type="button" data-action="gear-detail" data-slot="${esc(label)}" data-name="${esc(value)}" title="查看背包中的穿戴说明">${esc(value)}</button>`
        : esc(value)}${stageBadge || tagBadges || nippleLock ? `<div class="hq-pill-row" style="margin-top:2px">${stageBadge}${tagBadges}${nippleLock}</div>` : ''}</b></div>`;
    }).join('')}</div>`;
  };
  const stateRows = c.衣物状态 || {};
  return `
    ${section('服装', `${gearRows(CLOTHES_SLOT_SPECS.服装, c.服装, '服装')}${c.整体 ? `<div class="hq-gear-row"><span>整体</span><b>${esc(c.整体)}</b></div>` : ''}`)}
    ${section('身体饰品', gearRows(CLOTHES_SLOT_SPECS.饰品, c.饰品, '饰品'))}
    ${section('穿孔与标记', gearRows(CLOTHES_SLOT_SPECS.穿孔, c.穿孔, '穿孔'))}
    ${section('穿戴玩具', gearRows(CLOTHES_SLOT_SPECS.玩具, c.玩具, '玩具'), `<span class="hq-note">左/右胸槽位支持乳头塞及乳孔联锁提示</span>`)}
    ${section('衣物状态', `<div class="hq-grid-3">${kv('破损', stateRows.破损)}${kv('污渍', stateRows.污渍)}${kv('气味', stateRows.气味)}</div>`)}
  `;
}

return { renderRole, renderBody, renderPerspective, renderUterus, renderClothes };
})();

// ---- lib/ui/pages/social-fetish-skills.js ----
const { renderSocial, renderFetishExp, renderSkillsTitles } = (() => {




function renderSocial(state, ui) {
  const social = obj(state.宿主?.社交);
  const allList = uniqBy(social.人物列表, (p) => p.id || p.人物);
  const searchKw = String(ui?.npcSearch || '').trim().toLowerCase();
  const npcFilter = ui?.npcFilter || 'all';
  const list = allList.filter((p) => {
    if (npcFilter === 'present' && !p.在场) return false;
    if (npcFilter === 'locked' && !p.锁定) return false;
    if (!searchKw) return true;
    const hay = [p.人物, p.身份, p.种族, p.里身份, p.关系阶段, p.外貌, p.性格口癖, p.描述].join(' ').toLowerCase();
    return hay.includes(searchKw);
  });
  const selectedIds = ui?.selectedNpcIds instanceof Set ? [...ui.selectedNpcIds] : [];
  const rep = obj(social.风评);
  const surface = obj(rep.表世界);
  const under = obj(rep.里世界);
  const surfaceDim = obj(surface.维度);
  const underDim = obj(under.维度);
  const cheat = Boolean(state.系统?.作弊模式);
  const draftText = buildSocialSceneDraft(state, {
    note: ui?.socialDraftNote || '',
    selectedIds,
  });
  const toneByImp = (imp) => (imp === '核心' ? 'rose' : (imp === '重要' ? 'ok' : 'muted'));

  const addNpcForm = ui?.addingNpc
    ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>人物姓名<input data-field="npc-new-name" placeholder="例：沈知意" value="${esc(ui.newNpcName || '')}"></label>
          <label>表身份/关系<input data-field="npc-new-role" placeholder="例：学生会主席 / 邻桌同事" value="${esc(ui.newNpcRole || '')}"></label>
          <label>种族<input data-field="npc-new-race" placeholder="例：人类 / 犬族 / 魔物" value="${esc(ui.newNpcRace || '人类')}"></label>
          <label>里身份<input data-field="npc-new-secret" placeholder="例：暗网悬赏买家" value="${esc(ui.newNpcSecret || '')}"></label>
          <label>关系阶段<input data-field="npc-new-stage" placeholder="例：初识 / 暗中试探 / 支配契约" value="${esc(ui.newNpcStage || '初识')}"></label>
          <label>重要度<select data-field="npc-new-imp">${['核心', '重要', '阶段'].map((v) => `<option ${ui.newNpcImp === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label>出场状态<select data-field="npc-new-present"><option value="1" ${ui.newNpcPresent !== false ? 'selected' : ''}>当前在场</option><option value="0" ${ui.newNpcPresent === false ? 'selected' : ''}>暂未到场</option></select></label>
        </div>
        <label class="hq-field"><span>外貌特征</span><input data-field="npc-new-appearance" placeholder="简述外貌穿着特征（防止 AI 遗忘人设）" value="${esc(ui.newNpcAppearance || '')}"></label>
        <label class="hq-field"><span>性格与口癖</span><input data-field="npc-new-quirk" placeholder="例：温文尔雅但说话带命令腔" value="${esc(ui.newNpcQuirk || '')}"></label>
        <label class="hq-field"><span>关系与行为描述</span><textarea data-field="npc-new-desc" rows="2" placeholder="简述该人物对宿主的态度、掌握的秘密或出场倾向…">${esc(ui.newNpcDesc || '')}</textarea></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="social-add-npc-save">保存人物档案</button><button class="hq-btn hq-btn-xs" data-action="social-toggle-add">取消</button></div>
      </div>`
    : '';

  const npcCards = list.map((person, idx) => {
    const pid = person.id || `npc-${idx}`;
    const editing = ui?.editingNpcId === pid;
    const expanded = ui?.expandedNpcId === pid || editing;
    const present = Boolean(person.在场);
    const checked = ui?.selectedNpcIds instanceof Set && ui.selectedNpcIds.has(pid);
    const events = arr(person.关键事件);
    return `<article class="hq-social-card ${present ? 'is-present' : ''}" data-npc="${esc(pid)}">
      <div class="hq-social-head">
        <div class="hq-social-title">
          <b>${esc(person.人物 || '未命名')}</b>
          <small>${esc(person.身份 || '未知身份')}</small>
          ${person.种族 && person.种族 !== '人类' ? pill(person.种族, 'violet') : ''}
          ${person.关系阶段 ? pill(person.关系阶段, 'muted') : ''}
        </div>
        <div class="hq-social-badges">
          ${pill(person.重要度 || '重要', toneByImp(person.重要度))}
          <label class="hq-check-inline" title="仅将勾选或在场人物注入下轮设定"><input type="checkbox" data-action="npc-toggle-select" data-id="${esc(pid)}" ${checked ? 'checked' : ''}>同步</label>
          <button class="hq-btn hq-btn-xs ${present ? 'hq-btn-primary' : ''}" data-action="social-toggle-present" data-id="${esc(pid)}">${present ? '● 在场中' : '○ 设为在场'}</button>
          <button class="hq-btn hq-btn-xs" data-action="npc-expand-toggle" data-id="${esc(pid)}">${expanded ? '收起档案' : `档案(${events.length})`}</button>
        </div>
      </div>
      <div class="hq-social-stats">
        <span>好感 <b>${esc(person.好感 ?? 0)}</b></span>
        <span>支配 <b>${esc(person.支配 ?? 0)}</b></span>
        <span>疑虑 <b>${esc(person.疑虑 ?? 0)}</b></span>
        ${person.里身份 ? `<span>里身份 <b>${esc(person.里身份)}</b></span>` : ''}
        ${person.锁定 ? pill('用户锁定', 'muted') : ''}
      </div>
      <p class="hq-desc">${esc(person.描述 || '暂无描述')}</p>
      ${expanded ? `<div class="hq-npc-dossier">
        <div class="hq-grid-2">
          ${kv('种族', person.种族 || '人类')}
          ${kv('关系阶段', person.关系阶段 || '初识')}
          ${kv('外貌特征', person.外貌 || '未记录')}
          ${kv('性格口癖', person.性格口癖 || '未记录')}
        </div>
        <div class="hq-npc-events">
          <div class="hq-npc-events-head"><span>关键历史事件（${events.length}）</span><button class="hq-btn hq-btn-xs" data-action="npc-event-toggle" data-id="${esc(pid)}">+ 追加事件</button></div>
          ${ui?.addingNpcEventId === pid ? `<div class="hq-gen-custom"><input data-field="npc-event-text" placeholder="输入重大互动事件简述…" value="${esc(ui?.newNpcEventText || '')}"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="npc-event-save" data-id="${esc(pid)}">记录</button></div>` : ''}
          ${events.length ? events.map((ev) => `<div class="hq-npc-event-row"><small>${esc(ev.时间 || '近期')}</small><span>${esc(ev.事件 || '')}</span>${ev.影响 ? `<em>${esc(ev.影响)}</em>` : ''}</div>`).join('') : '<p class="hq-muted">暂无关键历史事件记录。</p>'}
        </div>
      </div>` : ''}
      ${(cheat || editing) ? `<div class="hq-social-edit">
        <div class="hq-cheat-inline">
          <button class="hq-btn hq-btn-xs" data-action="social-edit-toggle" data-id="${esc(pid)}">${editing ? '收起编辑' : '编辑档案'}</button>
          <button class="hq-btn hq-btn-xs" data-action="social-stat-delta" data-id="${esc(pid)}" data-stat="好感" data-delta="10">好感+10</button>
          <button class="hq-btn hq-btn-xs" data-action="social-stat-delta" data-id="${esc(pid)}" data-stat="支配" data-delta="10">支配+10</button>
          <button class="hq-btn hq-btn-xs" data-action="social-stat-delta" data-id="${esc(pid)}" data-stat="疑虑" data-delta="-10">疑虑-10</button>
          <button class="hq-btn hq-btn-xs hq-btn-danger" data-action="social-delete-npc" data-id="${esc(pid)}">删除</button>
        </div>
        ${editing ? `<div class="hq-inline-form">
          <div class="hq-form-grid">
            <label>表身份<input data-field="npc-edit-role" value="${esc(ui.editNpcRole ?? person.身份 ?? '')}"></label>
            <label>种族<input data-field="npc-edit-race" value="${esc(ui.editNpcRace ?? person.种族 ?? '人类')}"></label>
            <label>里身份<input data-field="npc-edit-secret" value="${esc(ui.editNpcSecret ?? person.里身份 ?? '')}"></label>
            <label>关系阶段<input data-field="npc-edit-stage" value="${esc(ui.editNpcStage ?? person.关系阶段 ?? '初识')}"></label>
          </div>
          <label class="hq-field"><span>外貌特征</span><input data-field="npc-edit-appearance" value="${esc(ui.editNpcAppearance ?? person.外貌 ?? '')}"></label>
          <label class="hq-field"><span>性格口癖</span><input data-field="npc-edit-quirk" value="${esc(ui.editNpcQuirk ?? person.性格口癖 ?? '')}"></label>
          <label class="hq-field"><span>描述（修改后锁定，避免被 AI 覆盖）</span><textarea data-field="npc-edit-desc" rows="2">${esc(ui.editNpcDesc ?? person.描述 ?? '')}</textarea></label>
          <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="social-save-npc" data-id="${esc(pid)}">保存修改</button></div>
        </div>` : ''}
      </div>` : ''}
    </article>`;
  }).join('') || '<p class="hq-muted">当前筛选下没有匹配的人物档案。</p>';

  const addButton = `<button class="hq-btn hq-btn-xs" data-action="social-toggle-add">${ui?.addingNpc ? '收起' : '+ 新增人物档案'}</button>`;
  const risk = Math.max(0, Math.min(100, num(rep.掉马风险)));
  const syncCount = allList.filter((p) => p.在场 || (p.id && ui?.selectedNpcIds?.has?.(p.id))).length;

  return `
    ${section('人物档案 / NPC 图鉴（按出场或点名精准注入）', `<p class="hq-note">独立持久化图鉴，记录表里身份、外貌、口癖与历史事件；下轮正文<b>仅同步「在场」或手动勾选的人物设定</b>，避免长线遗忘同时省 Token。</p>
      <div class="hq-dossier-toolbar">
        <input class="hq-dossier-search" data-field="npc-search" placeholder="搜索姓名、身份、种族或口癖…" value="${esc(ui?.npcSearch || '')}">
        <div class="hq-tagbar" style="margin:0">
          ${[['all', '全部'], ['present', '仅在场'], ['locked', '已锁定']].map(([k, lbl]) => `<button class="${npcFilter === k ? 'active' : ''}" data-action="npc-filter" data-filter="${k}">${lbl}</button>`).join('')}
        </div>
      </div>
      ${addNpcForm}
      <div class="hq-social-list">${npcCards}</div>
      <div class="hq-draft-box">
        <div class="hq-draft-head"><b>本轮场景与出场档案同步草稿（已选中 ${syncCount} 位）</b><div class="hq-c1-controls"><button class="hq-btn hq-btn-xs" data-action="social-enqueue-deck">加入指令舱</button><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="social-fill-draft">直接填入输入框</button></div></div>
        <pre class="hq-draft-preview">${esc(draftText)}</pre>
      </div>`, `${addButton}<span class="hq-note">${allList.filter((p) => p.在场).length} 位在场 / 共 ${allList.length} 位</span>`)}
    ${section('风评（表世界 / 里世界双轨）', `<div class="hq-world-grid">
      <article class="hq-world-card is-surface">
        <div class="hq-world-head"><span class="hq-eyebrow">SURFACE WORLD</span><b>表世界风评 · 现实认知</b></div>
        ${pill(surface.身份标签 || '未定型', 'jade')}
        ${bar('公众曝光度', surface.曝光度 ?? 0, 100, 'jade')}
        <p class="hq-desc">${esc(surface.总体评价 || '表世界尚无明显认知。')}</p>
        <div class="hq-kv-stack">
          ${kv('职场 / 在校', surfaceDim.职场与学校 || '未记录')}
          ${kv('家庭亲友', surfaceDim.家庭亲友 || '未记录')}
          ${kv('公众日常', surfaceDim.公众日常 || '未记录')}
        </div>
      </article>
      <article class="hq-world-card is-under">
        <div class="hq-world-head"><span class="hq-eyebrow">UNDERWORLD</span><b>里世界风评 · 暗面认知</b></div>
        ${pill(under.暗面代号 || '未传开', 'rose')}
        ${bar('暗面知名度', under.知名度 ?? 0, 100, 'rose')}
        <p class="hq-desc">${esc(under.总体评价 || '暗网与地下圈尚未流传。')}</p>
        <div class="hq-kv-stack">
          ${kv('网络暗面', underDim.网络暗面 || '未记录')}
          ${kv('地下圈子', underDim.地下圈子 || '未记录')}
          ${kv('异种传闻', underDim.异种与特殊传闻 || '未记录')}
        </div>
      </article>
    </div>
    <div class="hq-risk-box">
      ${bar('表里认知掉马风险（默认互不知情）', risk, 100, 'violet', `${risk} / 100`)}
      ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="social-risk-delta" data-delta="-10">风险 -10</button><button class="hq-btn hq-btn-xs" data-action="social-risk-delta" data-delta="10">风险 +10</button></div>` : ''}
      <p class="hq-note">${esc(rep.关联线索 || '当前表里世界尚未交叉拆穿。')}</p>
    </div>`, `<span class="hq-note">后续可继续头脑风暴扩充细分传闻</span>`)}
  `;
}

function renderFetishExp(state, ui) {
  const exp = obj(state.宿主?.性经验);
  const behaviors = obj(exp.行为);
  const cum = obj(exp.体内精液);
  const cheat = Boolean(state.系统?.作弊模式);
  const rawFetishes = arr(state.宿主?.性癖?.列表);
  const fetishes = deriveFetishFromExperience(rawFetishes, exp);

  const anchor = state.宿主?.职业状态?.当前锚点状态 || '日常';
  const defaultSlice = (anchor === '执勤' || anchor === '变身') ? '执勤战斗态' : '日常态';
  const activeSlice = ui?.fetishSliceMode || defaultSlice;
  const addFetishForm = ui?.addingFetish
    ? `<div class="hq-inline-form">
        <label class="hq-field"><span>从 K01/F06 词典预设选用（可选）</span>
          <select data-field="fetish-preset">
            <option value="">-- 自定义填写或下方选择预设 --</option>
            ${PRESET_FETISH_CATALOG.map((p) => `<option value="${esc(p.id)}" ${ui?.newFetishPresetId === p.id ? 'selected' : ''}>[${esc(p.来源包)}] ${esc(p.名称)}（${esc(p.类别)}）</option>`).join('')}
          </select>
        </label>
        <div class="hq-form-grid">
          <label>性癖名称<input data-field="fetish-new-name" placeholder="例：高跟与丝袜恋物" value="${esc(ui.newFetishName || '')}"></label>
          <label>类别<input data-field="fetish-new-cat" placeholder="例：恋物/日常" value="${esc(ui.newFetishCat || '综合')}"></label>
        </div>
        <label class="hq-field"><span>表现描述</span><textarea data-field="fetish-new-desc" rows="2" placeholder="触发该性癖时的身体或心理反应…">${esc(ui.newFetishDesc || '')}</textarea></label>
        <label class="hq-field"><span>Lv.3 条件反射觉醒词条（25–45 字，可选）</span><input data-field="fetish-new-awake" placeholder="例：听见高跟鞋脆响或察觉目光时脚背会先绷紧…" value="${esc(ui.newFetishAwake || '')}"></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="fetish-add-save">确认添加</button><button class="hq-btn hq-btn-xs" data-action="fetish-toggle-add">取消</button></div>
      </div>`
    : '';

  const fetishCards = fetishes.map((item, idx) => {
    const fid = item.id || `fetish-${idx}`;
    const info = item._lvInfo;
    const expLabel = info.isMax ? `${info.currentExp} EXP (MAX)` : `${info.currentExp} / ${info.nextLevelExp} EXP`;
    const slices = obj(item.三态切片);
    const sliceText = slices[activeSlice] || '';
    const isAwakened = info.level >= 3 || Boolean(item.觉醒癖好) || Boolean(sliceText);
    return `<article class="hq-fetish-card" data-fetish="${esc(fid)}">
      <div class="hq-fetish-head">
        <div class="hq-fetish-title">
          <span class="hq-lv-badge ${info.level >= 4 ? 'is-high' : ''}">LV.${info.level}</span>
          <b>${esc(item.名称 || '未命名性癖')}</b>
          ${pill(item.类别 || '综合', 'violet')}
          ${info.level >= 3 ? pill('Lv.3 已觉醒', 'rose') : ''}
        </div>
        <span class="hq-fetish-exp">${esc(expLabel)}</span>
      </div>
      ${bar(info.isMax ? '已达最高阶段' : `距 LV.${info.level + 1} 还差 ${info.needExp} EXP`, info.progressPct, 100, 'violet', `${info.progressPct}%`)}
      <p class="hq-desc">${esc(item.描述 || '暂无描述')}</p>
      ${isAwakened ? `<div class="hq-fetish-awake">
        ${item.觉醒癖好 ? `<div><span>Lv.3 觉醒条件反射</span><b>${esc(item.觉醒癖好)}</b></div>` : ''}
        ${sliceText ? `<div><span>当前切片 · ${esc(activeSlice)}</span><b>${esc(sliceText)}</b></div>` : ''}
      </div>` : ''}
      ${listOf(item.关联行为).length ? `<div class="hq-pill-row">${listOf(item.关联行为).map((b) => pill(`经验源 · ${b}`, 'muted')).join('')}</div>` : ''}
      ${cheat ? `<div class="hq-cheat-inline">
        <button class="hq-btn hq-btn-xs" data-action="fetish-adjust" data-id="${esc(fid)}" data-exp="-10">-10 EXP</button>
        <button class="hq-btn hq-btn-xs" data-action="fetish-adjust" data-id="${esc(fid)}" data-exp="10">+10 EXP</button>
        <button class="hq-btn hq-btn-xs" data-action="fetish-adjust" data-id="${esc(fid)}" data-exp="30">+30 EXP</button>
        <button class="hq-btn hq-btn-xs" data-action="fetish-level" data-id="${esc(fid)}" data-lv="-1">降1级</button>
        <button class="hq-btn hq-btn-xs" data-action="fetish-level" data-id="${esc(fid)}" data-lv="1">升1级</button>
        <button class="hq-btn hq-btn-xs hq-btn-danger" data-action="fetish-delete" data-id="${esc(fid)}">删除</button>
      </div>` : ''}
    </article>`;
  }).join('') || '<p class="hq-muted">还没有记录性癖条目。</p>';

  // 1) 模块化性经验统计项（优先读取 exp.统计项，缺失时按 SEX_STAT_SPECS 补齐）
  const rawStats = Array.isArray(exp.统计项) && exp.统计项.length
    ? exp.统计项
    : SEX_STAT_SPECS.map((label, idx) => ({ id: `st-${idx}`, 名称: label, 次数: num(exp[label]), 单位: '次', 说明: '' }));
  const addStatForm = cheat && ui?.addingSexStat
    ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>统计项名称<input data-field="sex-stat-name" placeholder="例：触手奸次数 / 口爆次数" value="${esc(ui.newSexStatName || '')}"></label>
          <label>说明 / 备注<input data-field="sex-stat-group" placeholder="例：与触手器官交互累计" value="${esc(ui.newSexStatGroup || '')}"></label>
        </div>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="sex-stat-add-save">保存统计项</button><button class="hq-btn hq-btn-xs" data-action="sex-stat-toggle-add">取消</button></div>
      </div>`
    : '';
  const statCards = rawStats.map((st) => {
    const sid = st.id || st.名称;
    return `<div class="hq-kv hq-stat-kv">
      <span>${esc(st.名称)}${st.说明 ? ` <small class="hq-muted" title="${esc(st.说明)}">·</small>` : ''}</span>
      <b class="num">${esc(num(st.次数))} ${esc(st.单位 || '次')}</b>
      ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs" data-action="sex-stat-delta" data-id="${esc(sid)}" data-delta="-1">-1</button><button class="hq-btn hq-btn-xs" data-action="sex-stat-delta" data-id="${esc(sid)}" data-delta="1">+1</button></div>` : ''}
    </div>`;
  }).join('');

  const behaviorRows = Object.entries(behaviors).map(([k, v]) => `<div class="hq-rel-row" style="grid-template-columns:.8fr .5fr 1.7fr"><span>${esc(k)}</span><span class="num">${esc(v.次数 ?? 0)} 次</span><span>${esc(v.描述 || '')}</span></div>`).join('');

  // 2) 体内精液累计总量（仅物种来源）
  const cumList = deriveCumulativeCum(exp);
  const totalCumMl = cumList.reduce((sum, r) => sum + num(r.总量ml), 0);
  const currentCumMl = Object.values(cum).reduce((sum, v) => sum + num(v), 0);
  const cumRows = cumList.map((row) => {
    const curVal = num(cum[row.部位]);
    return `<div class="hq-rel-row" style="grid-template-columns:.75fr .65fr 1.6fr">
      <span>${esc(row.部位)}${curVal > 0 ? ` <small class="hq-muted">(现存 ${curVal}ml)</small>` : ''}</span>
      <span class="num">${esc(row.总量ml)} ml ${cheat ? `<button class="hq-btn hq-btn-xs" data-action="cum-delta" data-part="${esc(row.部位)}" data-delta="10">+10</button>` : ''}</span>
      <span>${esc(row.物种来源.length ? row.物种来源.join('、') : '尚无物种来源记录')}</span>
    </div>`;
  }).join('');

  // 3) 五大物种分类合并统计性关系对象
  const speciesRows = deriveSpeciesPartners(exp, state.宿主?.关系?.性关系对象);
  const partnerRows = speciesRows.map((row) => `<div class="hq-rel-row" style="grid-template-columns:.85fr .65fr 1.7fr">
    <span><b>${esc(row.类别)}</b></span>
    <span class="num">${esc(row.次数)} 次 ${cheat ? `<button class="hq-btn hq-btn-xs" data-action="species-delta" data-group="${esc(row.类别)}" data-delta="-1">-1</button><button class="hq-btn hq-btn-xs" data-action="species-delta" data-group="${esc(row.类别)}" data-delta="1">+1</button>` : ''}</span>
    <span>${esc(row.物种描述 || '暂无记录')}</span>
  </div>`).join('');

  // 4) 性履历（第一次 & 最近一次）
  const historyRaw = Array.isArray(exp.性履历) && exp.性履历.length
    ? exp.性履历
    : SEX_HISTORY_SPECS.map((act, idx) => ({ id: `sh-${idx}`, 行为: act, 第一次: { 地点: '', 对象: '', 部位: '', 描述: '尚未发生' }, 最近: { 地点: '', 对象: '', 部位: '', 描述: '尚未发生' } }));
  const addHistoryForm = cheat && ui?.addingSexHistory
    ? `<div class="hq-inline-form">
        <label class="hq-field"><span>新增履历项目名称</span><input data-field="sex-history-name" placeholder="例：窒息性交 / 催眠调教" value="${esc(ui.newSexHistoryName || '')}"></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="sex-history-add-save">保存项目</button><button class="hq-btn hq-btn-xs" data-action="sex-history-toggle-add">取消</button></div>
      </div>`
    : '';
  const historyCards = historyRaw.map((item, idx) => {
    const hid = item.id || `hist-${idx}`;
    const first = obj(item.第一次);
    const last = obj(item.最近);
    const hasRecord = Boolean(first.对象 || first.地点 || (first.描述 && first.描述 !== '尚未发生' && !first.描述.startsWith('尚无首次')));
    const editing = cheat && ui?.editingSexHistoryId === hid;
    const fmtMeta = (x) => [x.对象 && `对象：${x.对象}`, x.地点 && `地点：${x.地点}`, x.部位 && `部位：${x.部位}`].filter(Boolean).join(' · ');
    return `<article class="hq-history-card ${hasRecord ? '' : 'is-empty'}">
      <div class="hq-history-head">
        <div><b>${esc(item.行为 || item.项目 || '未命名')}</b>${pill(hasRecord ? '已解锁' : '未经历', hasRecord ? 'rose' : 'muted')}</div>
        ${cheat ? `<button class="hq-btn hq-btn-xs" data-action="sex-history-edit-toggle" data-id="${esc(hid)}">${editing ? '收起' : '编辑履历'}</button>` : ''}
      </div>
      <div class="hq-history-cols">
        <div class="hq-history-slot">
          <span class="hq-eyebrow">FIRST TIME · 第一次</span>
          <small>${esc(fmtMeta(first) || '尚未留下首次记忆')}</small>
          <p>${esc(first.描述 || '尚未发生')}</p>
        </div>
        <div class="hq-history-slot">
          <span class="hq-eyebrow">LATEST · 最近一次</span>
          <small>${esc(fmtMeta(last) || '尚未更新最近记忆')}</small>
          <p>${esc(last.描述 || '尚未发生')}</p>
        </div>
      </div>
      ${editing ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>第一次对象<input data-field="sh-first-target" value="${esc(ui.editShFirstTarget ?? first.对象 ?? '')}"></label>
          <label>第一次地点<input data-field="sh-first-loc" value="${esc(ui.editShFirstLoc ?? first.地点 ?? '')}"></label>
          <label>第一次部位<input data-field="sh-first-part" value="${esc(ui.editShFirstPart ?? first.部位 ?? '')}"></label>
          <label>最近对象<input data-field="sh-last-target" value="${esc(ui.editShLastTarget ?? last.对象 ?? '')}"></label>
          <label>最近地点<input data-field="sh-last-loc" value="${esc(ui.editShLastLoc ?? last.地点 ?? '')}"></label>
          <label>最近部位<input data-field="sh-last-part" value="${esc(ui.editShLastPart ?? last.部位 ?? '')}"></label>
        </div>
        <label class="hq-field"><span>第一次描述</span><textarea data-field="sh-first-desc" rows="2">${esc(ui.editShFirstDesc ?? first.描述 ?? '')}</textarea></label>
        <label class="hq-field"><span>最近一次描述</span><textarea data-field="sh-last-desc" rows="2">${esc(ui.editShLastDesc ?? last.描述 ?? '')}</textarea></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="sex-history-edit-save" data-id="${esc(hid)}">保存履历</button></div>
      </div>` : ''}
    </article>`;
  }).join('');

  return `
    ${section('性癖（ERA 经验升级制 LV0–LV5 · 三态切片与 Lv.3 觉醒）', `<p class="hq-note">升级门槛：${HQ_FETISH_THRESHOLDS.map((v, i) => `LV${i}=${v}`).join(' · ')}；达到 LV.3 后写入日常条件反射觉醒词条，并按当前状态切片写入指令舱。${cheat ? '（作弊模式已开：可直接调经验与等级）' : '（前往【设置】或顶部开启「自由修改」可调级）'}</p>
      <div class="hq-c1-controls" style="margin-bottom:6px">
        <div class="hq-tagbar" style="margin:0">${['日常态', '执勤战斗态', '亲密态'].map((s) => `<button class="${activeSlice === s ? 'active' : ''}" data-action="fetish-slice-mode" data-slice="${esc(s)}">${esc(s)}</button>`).join('')}</div>
        <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="fetish-push-slice">按「${esc(activeSlice)}」写入指令舱</button>
        <button class="hq-btn hq-btn-xs" data-action="fetish-toggle-add">${ui?.addingFetish ? '收起表单' : '+ 从词典/自定义添加'}</button>
        ${cheat ? '<button class="hq-btn hq-btn-xs" data-action="fetish-sync-exp">按行为次数同步经验</button>' : ''}
      </div>
      ${addFetishForm}
      <div class="hq-fetish-list">${fetishCards}</div>`, `<span class="hq-note">共 ${fetishes.length} 项 · 锚点:${esc(anchor)}</span>`)}
    ${section('性经验统计（模块化计数 + 累计精液）', `<div class="hq-grid-3">${kv('接触物种大类 / 总次数', `${speciesRows.filter((r) => r.次数 > 0).length} 类 / ${exp.次数 ?? 0} 次`)}${statCards}</div>
      ${cheat ? `<div class="hq-c1-controls" style="margin-top:6px"><button class="hq-btn hq-btn-xs" data-action="sex-stat-toggle-add">${ui?.addingSexStat ? '收起' : '+ 新增统计种类'}</button></div>${addStatForm}` : ''}
      <div class="hq-rel-wrap" style="margin-top:6px"><div class="hq-rel-row hq-rel-head" style="grid-template-columns:.8fr .5fr 1.7fr"><span>行为</span><span>次数</span><span>描述</span></div>${behaviorRows || '<div class="hq-muted">未记录</div>'}</div>
      <div class="hq-rel-wrap" style="margin-top:6px"><div class="hq-rel-row hq-rel-head" style="grid-template-columns:.75fr .65fr 1.6fr"><span>体内精液累计</span><span>总获取量</span><span>物种来源（仅物种）</span></div>${cumRows || '<div class="hq-muted">未记录</div>'}</div>`, `<span class="hq-note">累计精液 ${totalCumMl} ml${currentCumMl ? ` · 现存 ${currentCumMl} ml` : ''}</span>`)}
    ${section('性关系对象（五大物种大类合并统计）', `<p class="hq-note">仅按「人形生物 / 动物 / 虫类 / 触手 / 魔物」合并统计总次数与参与物种，不录入个体人物姓名。</p>
      <div class="hq-rel-wrap"><div class="hq-rel-row hq-rel-head" style="grid-template-columns:.85fr .65fr 1.7fr"><span>大类</span><span>总次数</span><span>参与物种与说明</span></div>${partnerRows}</div>`, `<span class="hq-note">仅统计物种</span>`)}
    ${section('性履历（第一次 / 最近一次）', `${cheat ? `<div class="hq-c1-controls" style="margin-bottom:6px"><button class="hq-btn hq-btn-xs" data-action="sex-history-toggle-add">${ui?.addingSexHistory ? '收起' : '+ 新增履历项目'}</button></div>${addHistoryForm}` : ''}
      <div class="hq-history-list">${historyCards}</div>`, `<span class="hq-note">共 ${historyRaw.length} 项记录</span>`)}
  `;
}

function renderSkillsTitles(state, ui) {
  const bag = obj(state.宿主?.技能与称号);
  const cheat = Boolean(state.系统?.作弊模式);
  const regular = arr(bag.常规技能);
  const erotic = arr(bag.色情技能);
  const titles = arr(bag.称号成就);

  const renderSkillCards = (items, kind, emptyMsg) => items.map((s, idx) => {
    const sid = s.id || `${kind}-${idx}`;
    return `<article class="hq-skill-card">
      <div class="hq-skill-head"><b>${esc(s.名称 || '未命名')}</b>${pill(s.等级 || 'Lv.1', kind === 'erotic' ? 'rose' : 'ok')}</div>
      <div class="hq-pill-row">${s.类别 ? pill(s.类别, 'muted') : ''}${s.关联 ? pill(`关联 · ${s.关联}`, 'muted') : ''}</div>
      <p class="hq-desc">${esc(s.描述 || '暂无说明')}</p>
      ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs hq-btn-danger" data-action="skill-delete" data-kind="${esc(kind)}" data-id="${esc(sid)}">删除</button></div>` : ''}
    </article>`;
  }).join('') || `<p class="hq-muted">${emptyMsg}</p>`;

  const addSkillBox = (kind, label) => cheat && ui?.addingSkill === kind
    ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>名称<input data-field="skill-new-name" placeholder="输入${esc(label)}名称" value="${esc(ui.newSkillName || '')}"></label>
          <label>等级/阶位<input data-field="skill-new-level" placeholder="例：Lv.2 熟练" value="${esc(ui.newSkillLevel || 'Lv.1 初窥')}"></label>
        </div>
        <label class="hq-field"><span>说明 / 效果</span><textarea data-field="skill-new-desc" rows="2">${esc(ui.newSkillDesc || '')}</textarea></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="skill-add-save" data-kind="${esc(kind)}">确认添加</button><button class="hq-btn hq-btn-xs" data-action="skill-add-cancel">取消</button></div>
      </div>`
    : '';

  const titleCards = titles.map((t, idx) => {
    const tid = t.id || `title-${idx}`;
    const worn = Boolean(t.佩戴);
    return `<article class="hq-title-card ${worn ? 'is-equipped' : ''}">
      <div class="hq-skill-head">
        <div><b>${esc(t.名称 || '未命名称号')}</b>${pill(t.品质 || '普通', t.品质 === '核心' ? 'rose' : 'muted')}</div>
        <button class="hq-btn hq-btn-xs ${worn ? 'hq-btn-primary' : ''}" data-action="title-toggle-equip" data-id="${esc(tid)}">${worn ? '★ 佩戴中' : '佩戴'}</button>
      </div>
      <p class="hq-desc">${esc(t.效果 || '暂无效果说明')}</p>
      <small class="hq-note">获取来源：${esc(t.来源 || '剧情重大事件')}</small>
      ${cheat ? `<div class="hq-cheat-inline"><button class="hq-btn hq-btn-xs hq-btn-danger" data-action="skill-delete" data-kind="title" data-id="${esc(tid)}">删除</button></div>` : ''}
    </article>`;
  }).join('') || '<p class="hq-muted">尚未获得任何称号成就。</p>';

  return `
    ${section('常规技能', `${addSkillBox('regular', '常规技能')}<div class="hq-skill-grid">${renderSkillCards(regular, 'regular', '尚未记录常规技能。')}</div>`, `${cheat ? `<button class="hq-btn hq-btn-xs" data-action="skill-add-open" data-kind="regular">+ 添加</button>` : ''}<span class="hq-note">${regular.length} 项</span>`)}
    ${section('色情技能', `${addSkillBox('erotic', '色情技能')}<div class="hq-skill-grid">${renderSkillCards(erotic, 'erotic', '尚未记录色情技能。')}</div>`, `${cheat ? `<button class="hq-btn hq-btn-xs" data-action="skill-add-open" data-kind="erotic">+ 添加</button>` : ''}<span class="hq-note">${erotic.length} 项</span>`)}
    ${section('称号成就（卡琳典狱长风格预留）', `${addSkillBox('title', '称号成就')}<div class="hq-title-list">${titleCards}</div>`, `${cheat ? `<button class="hq-btn hq-btn-xs" data-action="skill-add-open" data-kind="title">+ 添加称号</button>` : ''}<span class="hq-note">已佩戴 ${titles.filter((t) => t.佩戴).length} 枚</span>`)}
  `;
}

return { renderSocial, renderFetishExp, renderSkillsTitles };
})();

// ---- lib/ui/registry.js ----
const { UI_TABS, renderRegisteredTab } = (() => {




const UI_TABS = MODULE_TABS.map((t) => [t.id, t.label]);

function renderRegisteredTab(tabId, state, ui, host, extra = {}) {
  switch (tabId) {
    case 'role':
      return renderRole(state, ui);
    case 'body':
      return renderBody(state, ui);
    case 'perspective':
      return renderPerspective(state, ui);
    case 'clothes':
      return renderClothes(state);
    case 'social':
      return renderSocial(state, ui);
    case 'fetish_exp':
      return renderFetishExp(state, ui);
    case 'skills_titles':
      return renderSkillsTitles(state, ui);
    case 'shop':
      return extra.shop ? extra.shop(state, ui) : '';
    case 'system':
      return extra.system ? extra.system(state, ui) : '';
    case 'settings':
      return extra.settings ? extra.settings(state, ui) : '';
    case 'records':
      return extra.records ? extra.records(state, ui) : '';
    default:
      return renderRole(state, ui);
  }
}

return { UI_TABS, renderRegisteredTab };
})();

// ---- lib/astra-perspective-runtime.js ----
const { RUNTIME_VERSION, validateRuntimePack, evaluateRuntimePose, createDefaultFrontPack, AstraPerspectiveRuntime } = (() => {
// Standalone lightweight Astra Perspective Runtime (ES Module mirror for Host Training System).
// Zero editor DOM, zero eval/Function, zero network calls, zero state mutation.

const RUNTIME_VERSION = 'astra-perspective-runtime/1.0';
const PACK_FORMAT = 'astra-runtime-pack/1.0';
const BUDGETS = Object.freeze({ vertices: 8192, triangles: 16384, batches: 64, textures: 32 });

const VERTEX_SHADER = `
  attribute vec2 a_position;
  attribute vec2 a_uv;
  uniform vec2 u_viewport;
  uniform vec2 u_pan;
  uniform float u_scale;
  varying vec2 v_uv;
  void main() {
    vec2 screen = a_position * u_scale + u_pan;
    vec2 clip = (screen / u_viewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    v_uv = a_uv;
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform sampler2D u_image;
  uniform vec4 u_fill;
  uniform float u_has_image;
  uniform float u_texture_opacity;
  uniform float u_opacity;
  uniform float u_has_fill;
  uniform float u_repeat;
  uniform float u_tile_scale;
  varying vec2 v_uv;
  void main() {
    vec2 sampleUv = u_repeat > 0.5 ? fract(v_uv * u_tile_scale) : v_uv;
    vec4 texel = texture2D(u_image, sampleUv);
    float inside = u_repeat > 0.5 ? 1.0 : step(0.0, v_uv.x) * step(v_uv.x, 1.0) * step(0.0, v_uv.y) * step(v_uv.y, 1.0);
    texel *= inside * u_texture_opacity * u_has_image;
    vec4 background = u_fill * u_has_fill;
    float remain = 1.0 - texel.a;
    vec4 composed = vec4(texel.rgb + background.rgb * background.a * remain, texel.a + background.a * remain);
    gl_FragColor = composed * u_opacity;
  }
`;

const rtFinite = (n) => typeof n === 'number' && Number.isFinite(n);
const rtClamp = (n, min, max) => Math.max(min, Math.min(max, rtFinite(n) ? n : min));
const rtLerp = (a, b, t) => a + (b - a) * t;

function rtParseColor(value) {
  if (Array.isArray(value)) return [0, 1, 2, 3].map((i) => rtClamp(Number(value[i] ?? (i === 3 ? 1 : 0)), 0, 1));
  const text = typeof value === 'string' ? value.trim() : '';
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const s = hex[1];
    if (s.length === 3 || s.length === 4) {
      return [
        parseInt(s[0] + s[0], 16) / 255,
        parseInt(s[1] + s[1], 16) / 255,
        parseInt(s[2] + s[2], 16) / 255,
        s.length === 4 ? parseInt(s[3] + s[3], 16) / 255 : 1,
      ];
    }
    if (s.length === 6 || s.length === 8) {
      return [
        parseInt(s.slice(0, 2), 16) / 255,
        parseInt(s.slice(2, 4), 16) / 255,
        parseInt(s.slice(4, 6), 16) / 255,
        s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1,
      ];
    }
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(text);
  if (rgb) {
    return [
      rtClamp(Number(rgb[1]) / 255, 0, 1),
      rtClamp(Number(rgb[2]) / 255, 0, 1),
      rtClamp(Number(rgb[3]) / 255, 0, 1),
      rtClamp(rgb[4] ? (rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : Number(rgb[4])) : 1, 0, 1),
    ];
  }
  return [0.73, 0.54, 0.57, 1];
}

function validateRuntimePack(pack) {
  const issues = [];
  const bad = (code, message) => issues.push({ code: `runtime-pack.${code}`, message });
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    bad('root', '资产包必须为 JSON 对象。');
    return { valid: false, issues };
  }
  if (pack.format !== PACK_FORMAT) bad('format', `不支持的资产包格式：${String(pack.format || '未知')}（需要 ${PACK_FORMAT}）。`);
  if (!pack.viewport || !rtFinite(pack.viewport.width) || !rtFinite(pack.viewport.height) || pack.viewport.width <= 0 || pack.viewport.height <= 0) {
    bad('viewport', '资产包缺少有效的 viewport 宽高。');
  }
  const batches = pack.rig?.batches;
  if (!Array.isArray(batches) || !batches.length) {
    bad('batches', '资产包 rig.batches 为空，缺少可绘制网格。');
    return { valid: false, issues };
  }
  if (batches.length > BUDGETS.batches) bad('batch-budget', `批次数 ${batches.length} 超出上限 ${BUDGETS.batches}。`);
  if (Array.isArray(pack.textures) && pack.textures.length > BUDGETS.textures) {
    bad('texture-budget', `纹理数量 ${pack.textures.length} 超出上限 ${BUDGETS.textures}。`);
  }

  let totalVerts = 0;
  let totalTris = 0;
  for (let bi = 0; bi < batches.length; bi += 1) {
    const b = batches[bi];
    if (!b || typeof b !== 'object' || !b.corners) {
      bad('batch', `批次 #${bi} 缺少 corners。`);
      continue;
    }
    const base = b.corners.restClosed;
    if (!Array.isArray(base) || base.length < 6 || base.length % 2 !== 0 || !base.every(rtFinite)) {
      bad('corners', `批次 ${b.id || bi} restClosed 顶点数组无效。`);
      continue;
    }
    const vc = base.length / 2;
    totalVerts += vc;
    for (const reqCorner of ['restOpen', 'expandedClosed', 'expandedOpen']) {
      const arr = b.corners[reqCorner];
      if (!Array.isArray(arr) || arr.length !== base.length || !arr.every(rtFinite)) {
        bad('corners', `批次 ${b.id || bi} 在 ${reqCorner} 的顶点数与 restClosed 不一致。`);
      }
    }
    for (const optCorner of ['hyperClosed', 'hyperOpen']) {
      const arr = b.corners[optCorner];
      if (arr !== undefined && (!Array.isArray(arr) || arr.length !== base.length || !arr.every(rtFinite))) {
        bad('hyper-corners', `批次 ${b.id || bi} 在 ${optCorner} 的顶点数不一致。`);
      }
    }
    if (!Array.isArray(b.uv) || b.uv.length !== base.length || !b.uv.every(rtFinite)) {
      bad('uv', `批次 ${b.id || bi} UV 长度与顶点不匹配。`);
    }
    if (!Array.isArray(b.indices) || !b.indices.length || b.indices.length % 3 !== 0 || b.indices.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= vc)) {
      bad('indices', `批次 ${b.id || bi} 三角索引越界或长度不为 3 的倍数。`);
    } else {
      totalTris += b.indices.length / 3;
    }
  }
  if (totalVerts > BUDGETS.vertices) bad('vertex-budget', `总顶点数 ${totalVerts} 超出上限 ${BUDGETS.vertices}。`);
  if (totalTris > BUDGETS.triangles) bad('triangle-budget', `总三角数 ${totalTris} 超出上限 ${BUDGETS.triangles}。`);

  return { valid: issues.length === 0, issues };
}

function deriveDrivers(snapshot) {
  const u = snapshot?.uterus || {};
  const preg = snapshot?.pregnancy || {};
  const cervix = snapshot?.cervix || {};
  const liquid = snapshot?.liquid || {};

  const occRatio = rtFinite(u.occupancy_ratio)
    ? rtClamp(u.occupancy_ratio, 0, 1)
    : (rtFinite(u.current_ml) && rtFinite(u.capacity_ml) && u.capacity_ml > 0 ? rtClamp(u.current_ml / u.capacity_ml, 0, 1) : null);

  let pregRatio = null;
  if (preg.active === true) {
    pregRatio = rtFinite(preg.weeks) ? rtClamp(preg.weeks / 40, 0.15, 1) : 0.25;
  } else if (preg.active === false) {
    pregRatio = 0;
  }

  let autoT = 0;
  if (occRatio !== null || pregRatio !== null) {
    autoT = rtClamp(Math.max(occRatio ?? 0, pregRatio ?? 0), 0, 1);
  } else if (u.shape_semantics === 'term') autoT = 0.85;
  else if (u.shape_semantics === 'mid') autoT = 0.55;
  else if (u.shape_semantics === 'early') autoT = 0.22;

  const autoHyperT = rtFinite(u.hyper_ratio) ? rtClamp(u.hyper_ratio, 0, 1) : 0;

  let autoGateOpen = 0.1;
  if (rtFinite(cervix.opening_ratio)) {
    autoGateOpen = rtClamp(cervix.opening_ratio, 0, 1);
  } else if (rtFinite(cervix.opening_mm)) {
    const mm = cervix.opening_mm;
    autoGateOpen = rtClamp(mm > 10 ? mm / 100 : mm / 10, 0, 1);
  } else if (cervix.state === 'open') {
    autoGateOpen = 0.7;
  } else if (cervix.state === 'soft') {
    autoGateOpen = 0.35;
  } else if (cervix.state === 'closed') {
    autoGateOpen = 0.05;
  }

  let liquidLevel = null;
  if (rtFinite(liquid.fill_ratio)) {
    liquidLevel = rtClamp(liquid.fill_ratio, 0, 1);
  } else if (rtFinite(liquid.volume_ml) && rtFinite(u.capacity_ml) && u.capacity_ml > 0) {
    liquidLevel = rtClamp(liquid.volume_ml / u.capacity_ml, 0, 1);
  } else if (occRatio !== null && (rtFinite(liquid.volume_ml) || u.current_ml > 0)) {
    liquidLevel = occRatio;
  }

  const colorRaw = typeof liquid.color === 'string' && liquid.color.trim() ? liquid.color.trim() : '#c97a95';
  return { t: autoT, hyperT: autoHyperT, gateOpen: autoGateOpen, liquidLevel, liquidColor: colorRaw };
}

function interpolateCorners(corners, t, g, h) {
  const rc = corners.restClosed;
  const ro = corners.restOpen;
  const ec = corners.expandedClosed;
  const eo = corners.expandedOpen;
  const hc = h > 0 && corners.hyperClosed ? corners.hyperClosed : null;
  const ho = h > 0 && (corners.hyperOpen || corners.hyperClosed) ? (corners.hyperOpen || corners.hyperClosed) : null;

  const n = rc.length;
  const out = new Float32Array(n);
  const w00 = (1 - t) * (1 - g);
  const w01 = (1 - t) * g;
  const w10 = t * (1 - g);
  const w11 = t * g;
  for (let i = 0; i < n; i += 1) {
    const effEC = hc ? rtLerp(ec[i], hc[i], h) : ec[i];
    const effEO = ho ? rtLerp(eo[i], ho[i], h) : eo[i];
    out[i] = w00 * rc[i] + w01 * ro[i] + w10 * effEC + w11 * effEO;
  }
  return out;
}

function evaluateRuntimePose(pack, snapshot = null, viewOverride = null) {
  const derived = deriveDrivers(snapshot);
  const t = rtFinite(viewOverride?.t) ? rtClamp(viewOverride.t, 0, 1) : derived.t;
  const hyperT = rtFinite(viewOverride?.hyperT) ? rtClamp(viewOverride.hyperT, 0, 1) : derived.hyperT;
  const gateOpen = rtFinite(viewOverride?.gateOpen) ? rtClamp(viewOverride.gateOpen, 0, 1) : derived.gateOpen;
  const showLiquid = viewOverride?.showLiquid !== false;
  const liquidLevel = rtFinite(viewOverride?.liquidLevel) ? rtClamp(viewOverride.liquidLevel, 0, 1) : derived.liquidLevel;
  const liquidColor = typeof viewOverride?.liquidColor === 'string' && viewOverride.liquidColor.trim()
    ? viewOverride.liquidColor.trim()
    : derived.liquidColor;

  const rawBatches = (pack?.rig?.batches || []).slice().sort((a, b) => (a.layerOrder ?? 0) - (b.layerOrder ?? 0));
  const batches = rawBatches.map((b) => ({
    id: b.id,
    name: b.name,
    role: b.role || 'wall',
    layerOrder: b.layerOrder ?? 0,
    fill: b.fill || '#bb8b92',
    opacity: rtFinite(b.opacity) ? rtClamp(b.opacity, 0, 1) : 1,
    textureId: b.textureId || null,
    textureOpacity: rtFinite(b.textureOpacity) ? rtClamp(b.textureOpacity, 0, 1) : 1,
    repeat: Boolean(b.repeat),
    tileScale: rtFinite(b.tileScale) ? rtClamp(b.tileScale, 0.25, 16) : 1,
    uv: b.uv,
    indices: b.indices,
    positions: interpolateCorners(b.corners, t, gateOpen, hyperT),
  }));

  const cavities = (pack?.rig?.cavities || []).map((c) => ({
    id: c.id,
    name: c.name || c.id,
    fill: c.fill || '#351724',
    points: c.corners?.restClosed ? interpolateCorners(c.corners, t, gateOpen, hyperT) : new Float32Array(0),
  })).filter((c) => c.points.length >= 6);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of batches) {
    const p = b.positions;
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < minX) minX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1];
      if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] > maxY) maxY = p[i + 1];
    }
  }
  const bounds = rtFinite(minX) && maxX > minX && maxY > minY
    ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
    : (pack?.fitBounds || { x: 0, y: 0, width: pack?.viewport?.width || 1000, height: pack?.viewport?.height || 900 });

  return { t, hyperT, gateOpen, showLiquid, liquidLevel, liquidColor, batches, cavities, bounds };
}

function createDefaultFrontPack() {
  const segU = 4;
  const segV = 8;
  const CORNERS = [['restClosed', 0, 0, 0], ['restOpen', 0, 1, 0], ['expandedClosed', 1, 0, 0], ['expandedOpen', 1, 1, 0], ['hyperClosed', 1, 0, 1], ['hyperOpen', 1, 1, 1]];
  function strip(id, name, role, layerOrder, fill, opacity, evalSides) {
    const uv = [], indices = [], corners = {};
    for (let j = 0; j <= segV; j += 1) for (let i = 0; i <= segU; i += 1) uv.push(i / segU, j / segV);
    for (let j = 0; j < segV; j += 1) for (let i = 0; i < segU; i += 1) {
      const a = j * (segU + 1) + i, b = a + 1, d = (j + 1) * (segU + 1) + i, c = d + 1;
      indices.push(a, b, c, a, c, d);
    }
    for (const [k, t, g, h] of CORNERS) {
      const coords = [];
      for (let j = 0; j <= segV; j += 1) {
        const v = j / segV;
        for (let i = 0; i <= segU; i += 1) {
          const u = i / segU;
          const [lx, ly, rx, ry] = evalSides(v, t, g, h);
          coords.push(Math.round((lx + (rx - lx) * u) * 100) / 100, Math.round((ly + (ry - ly) * u) * 100) / 100);
        }
      }
      corners[k] = coords;
    }
    return { id, name, partId: id, role, layerOrder, fill, opacity, textureId: null, textureOpacity: 1, repeat: false, tileScale: 1, uv, indices, vertexCount: (segU + 1) * (segV + 1), corners };
  }
  const halfX = (v, t, h) => v < 0.55 ? rtLerp(105 + t * 115 + h * 110, 82 + t * 130 + h * 135, v / 0.55) : rtLerp(82 + t * 130 + h * 135, 22 + t * 18 + h * 18, (v - 0.55) / 0.45);
  const upY = (v, t, h) => rtLerp(235 - t * 65 - h * 55, 475 + t * 20, v) - Math.sin(v * Math.PI * 0.5) * 18 * (t + h * 0.5) * (1 - v);
  const thick = (v, t, h) => (48 - t * 12 - h * 10) * (0.95 - 0.15 * v);
  const cxHalf = (v, t, g, h) => rtLerp((18 + g * 34 + t * 8 + h * 8) * (1 - v * 0.25), 12 + g * 32 + t * 6, v);
  const upperCavity = {}, lowerCavity = {};
  for (const [k, t, g, h] of CORNERS) {
    const lp = [], rp = [], ll = [], lr = [];
    for (let i = 0; i <= 8; i += 1) { const v = i / 8, w = halfX(v, t, h), y = upY(v, t, h); lp.push([500 - w, y]); rp.unshift([500 + w, y]); }
    upperCavity[k] = [...lp, ...rp].flat();
    for (let i = 0; i <= 5; i += 1) { const v = i / 5, y = 475 + t * 20 + v * 255, w = cxHalf(v, t, g, h); ll.push([500 - w, y]); lr.unshift([500 + w, y]); }
    lowerCavity[k] = [...ll, ...lr].flat();
  }
  return {
    format: PACK_FORMAT,
    version: PACK_FORMAT,
    anatomyVariant: 'front-default',
    meta: { projectId: 'astra-default-front-demo', projectName: '内置示例正面模型', hasHyper: true, isDefaultDemo: true },
    viewport: { width: 1000, height: 900 },
    fitBounds: { x: 110, y: 110, width: 780, height: 640 },
    rig: {
      hasHyper: true,
      batches: [
        strip('cavity-upper', '宫腔背底', 'cavity', 0, '#431e2c', 0.88, (v, t, g, h) => [500 - halfX(v, t, h), upY(v, t, h), 500 + halfX(v, t, h), upY(v, t, h)]),
        strip('wall-left', '左侧子宫壁', 'wall', 1, '#c9788e', 0.94, (v, t, g, h) => { const ix = 500 - halfX(v, t, h), iy = upY(v, t, h); return [ix - thick(v, t, h), iy - (v < 0.2 ? 18 * (1 - v / 0.2) : 0), ix, iy]; }),
        strip('wall-right', '右侧子宫壁', 'wall', 2, '#c9788e', 0.94, (v, t, g, h) => { const ix = 500 + halfX(v, t, h), iy = upY(v, t, h); return [ix, iy, ix + thick(v, t, h), iy - (v < 0.2 ? 18 * (1 - v / 0.2) : 0)]; }),
        strip('wall-fundus', '宫底穹顶', 'wall', 3, '#b8637a', 0.96, (v, t, g, h) => { const half = halfX(0, t, h) + thick(0, t, h) * 0.95, y0 = upY(0, t, h) + Math.sin(v * Math.PI) * 14, y1 = y0 - (54 - t * 12 - h * 10) - Math.sin(v * Math.PI) * 18, x = 500 - half + half * 2 * v; return [x, y1, x, y0]; }),
        strip('cervix-left', '左侧宫颈与阴道', 'wall', 4, '#d38a9e', 0.92, (v, t, g, h) => { const y = 475 + t * 20 + v * 255, ix = 500 - cxHalf(v, t, g, h); return [ix - (40 - g * 8), y, ix, y]; }),
        strip('cervix-right', '右侧宫颈与阴道', 'wall', 5, '#d38a9e', 0.92, (v, t, g, h) => { const y = 475 + t * 20 + v * 255, ix = 500 + cxHalf(v, t, g, h); return [ix, y, ix + (40 - g * 8), y]; }),
      ],
      cavities: [
        { id: 'cavity-upper', name: '宫腔', fill: '#431e2c', corners: upperCavity },
        { id: 'cavity-lower', name: '阴道腔', fill: '#351724', corners: lowerCavity },
      ],
    },
    textures: [],
    physicsMeta: { config: {} },
  };
}

function mountAstraRuntime(container, assetPack, options = {}) {
  if (!container || typeof container.append !== 'function') {
    throw new TypeError('AstraPerspectiveRuntime.mount 需要有效的容器元素。');
  }
  const win = typeof window !== 'undefined' ? window : globalThis;
  const doc = container.ownerDocument || win.document;
  const initialPack = assetPack || createDefaultFrontPack();
  const check = validateRuntimePack(initialPack);
  if (!check.valid) {
    throw new Error(`Astra 资产包校验失败：${check.issues[0]?.message || '未知格式错误'}`);
  }

  let pack = initialPack;
  let snapshot = options.snapshot || null;
  let viewOverride = options.view ? { ...options.view } : null;
  let cam = { zoom: 1, panX: 0, panY: 0 };
  let paused = false;
  let disposed = false;
  let dirty = true;
  let rafId = 0;
  let backend = 'none';
  let degradedReason = null;
  let lastDrawMs = 0;
  let draws = 0;

  const stage = doc.createElement('div');
  stage.className = 'astra-rt-stage hq-astra-stage';
  stage.style.position = 'relative';
  stage.style.width = '100%';
  stage.style.height = '100%';
  stage.style.minHeight = `${options.minHeight || 220}px`;
  stage.style.overflow = 'hidden';
  stage.style.touchAction = 'none';
  stage.style.userSelect = 'none';

  const glCanvas = doc.createElement('canvas');
  glCanvas.className = 'astra-rt-gl';
  glCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';

  const fxCanvas = doc.createElement('canvas');
  fxCanvas.className = 'astra-rt-fx';
  fxCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none';

  stage.append(glCanvas, fxCanvas);
  container.replaceChildren(stage);

  let gl = null;
  let ctx2dFallback = null;
  let fxCtx = null;
  let program = null;
  let shaders = [];
  let buffers = {};
  let locations = null;
  const glTextures = new Map();
  const decodedImages = new Map();

  function dropGlHandles() {
    if (!gl) return;
    try {
      Object.values(buffers).forEach((b) => b && gl.deleteBuffer(b));
      for (const tex of glTextures.values()) if (tex) gl.deleteTexture(tex);
      if (program) gl.deleteProgram(program);
      shaders.forEach((s) => s && gl.deleteShader(s));
    } catch {}
    buffers = {};
    program = null;
    shaders = [];
    glTextures.clear();
  }

  function initBackend() {
    glTextures.clear();
    decodedImages.clear();
    try {
      fxCtx = typeof fxCanvas.getContext === 'function' ? fxCanvas.getContext('2d') : null;
    } catch { fxCtx = null; }
    try {
      gl = typeof glCanvas.getContext === 'function'
        ? (glCanvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: true }) ||
           glCanvas.getContext('experimental-webgl', { alpha: true, premultipliedAlpha: true, antialias: true }))
        : null;
    } catch { gl = null; }

    if (gl) {
      try {
        const vs = gl.createShader(gl.VERTEX_SHADER);
        gl.shaderSource(vs, VERTEX_SHADER);
        gl.compileShader(vs);
        if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(vs) || 'VS failed');
        const fs = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(fs, FRAGMENT_SHADER);
        gl.compileShader(fs);
        if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(fs) || 'FS failed');
        shaders = [vs, fs];
        program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'Program link failed');
        locations = {
          position: gl.getAttribLocation(program, 'a_position'),
          uv: gl.getAttribLocation(program, 'a_uv'),
          viewport: gl.getUniformLocation(program, 'u_viewport'),
          pan: gl.getUniformLocation(program, 'u_pan'),
          scale: gl.getUniformLocation(program, 'u_scale'),
          image: gl.getUniformLocation(program, 'u_image'),
          fill: gl.getUniformLocation(program, 'u_fill'),
          hasImage: gl.getUniformLocation(program, 'u_has_image'),
          textureOpacity: gl.getUniformLocation(program, 'u_texture_opacity'),
          opacity: gl.getUniformLocation(program, 'u_opacity'),
          hasFill: gl.getUniformLocation(program, 'u_has_fill'),
          repeat: gl.getUniformLocation(program, 'u_repeat'),
          tileScale: gl.getUniformLocation(program, 'u_tile_scale'),
        };
        buffers = { position: gl.createBuffer(), uv: gl.createBuffer(), index: gl.createBuffer() };
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        backend = 'webgl';
        degradedReason = null;
        return;
      } catch (err) {
        dropGlHandles();
        gl = null;
        degradedReason = err?.message || 'webgl-init-failed';
      }
    } else {
      degradedReason = 'webgl-unavailable';
    }

    try {
      ctx2dFallback = typeof glCanvas.getContext === 'function' ? glCanvas.getContext('2d') : null;
    } catch { ctx2dFallback = null; }
    if (ctx2dFallback) {
      backend = 'canvas2d';
      options.onDegrade?.(degradedReason);
    } else {
      backend = 'degraded';
      degradedReason = degradedReason || 'no-canvas-context';
      options.onDegrade?.(degradedReason);
    }
  }

  function ensureTextureLoaded(texDef) {
    if (!texDef || !texDef.id || !texDef.data) return;
    if (decodedImages.has(texDef.id)) return;
    if (typeof win.Image !== 'function') return;
    const entry = { status: 'loading', image: null };
    decodedImages.set(texDef.id, entry);
    const img = new win.Image();
    img.onload = () => {
      if (disposed) return;
      entry.status = 'ready';
      entry.image = img;
      if (gl && !glTextures.has(texDef.id)) {
        try {
          const glTex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, glTex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
          glTextures.set(texDef.id, glTex);
        } catch {}
      }
      markDirty();
    };
    img.onerror = () => { entry.status = 'error'; };
    img.src = texDef.data;
  }

  function syncPackTextures() {
    for (const texDef of pack.textures || []) ensureTextureLoaded(texDef);
  }

  function computeCamera(pose, cssW, cssH) {
    const b = pose.bounds || pack.fitBounds || { x: 0, y: 0, width: pack.viewport.width, height: pack.viewport.height };
    const pad = 0.86;
    const baseScale = Math.min((cssW * pad) / Math.max(1, b.width), (cssH * pad) / Math.max(1, b.height));
    const scale = baseScale * cam.zoom;
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const panX = cssW / 2 - cx * scale + cam.panX;
    const panY = cssH / 2 - cy * scale + cam.panY;
    return { scale, panX, panY };
  }

  function renderFrame() {
    rafId = 0;
    if (disposed || paused || !dirty) return;
    dirty = false;
    const start = win.performance?.now?.() ?? Date.now();
    const rect = stage.getBoundingClientRect?.() || { width: 320, height: 240 };
    const cssW = Math.max(180, rect.width || stage.clientWidth || 320);
    const cssH = Math.max(180, rect.height || stage.clientHeight || 240);
    const dpr = rtClamp(win.devicePixelRatio || 1, 1, options.maxDpr || 2);
    const pxW = Math.max(1, Math.round(cssW * dpr));
    const pxH = Math.max(1, Math.round(cssH * dpr));

    if (glCanvas.width !== pxW) glCanvas.width = pxW;
    if (glCanvas.height !== pxH) glCanvas.height = pxH;
    if (fxCanvas.width !== pxW) fxCanvas.width = pxW;
    if (fxCanvas.height !== pxH) fxCanvas.height = pxH;

    const pose = evaluateRuntimePose(pack, snapshot, viewOverride);
    const transform = computeCamera(pose, cssW, cssH);

    if (backend === 'webgl' && gl && program) {
      gl.viewport(0, 0, pxW, pxH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(program);
      gl.uniform2f(locations.viewport, cssW, cssH);
      gl.uniform2f(locations.pan, transform.panX, transform.panY);
      gl.uniform1f(locations.scale, transform.scale);

      for (const batch of pose.batches) {
        const rgba = rtParseColor(batch.fill);
        const glTex = batch.textureId ? glTextures.get(batch.textureId) || null : null;
        gl.uniform4fv(locations.fill, rgba);
        gl.uniform1f(locations.hasFill, rgba[3] > 0 ? 1 : 0);
        gl.uniform1f(locations.hasImage, glTex ? 1 : 0);
        gl.uniform1f(locations.textureOpacity, batch.textureOpacity);
        gl.uniform1f(locations.opacity, batch.opacity);
        gl.uniform1f(locations.repeat, batch.repeat ? 1 : 0);
        gl.uniform1f(locations.tileScale, batch.tileScale);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glTex);
        gl.uniform1i(locations.image, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.position);
        gl.bufferData(gl.ARRAY_BUFFER, batch.positions, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(locations.position);
        gl.vertexAttribPointer(locations.position, 2, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.uv);
        gl.bufferData(gl.ARRAY_BUFFER, batch.uv instanceof Float32Array ? batch.uv : new Float32Array(batch.uv), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(locations.uv);
        gl.vertexAttribPointer(locations.uv, 2, gl.FLOAT, false, 0, 0);

        const indexArr = batch.indices instanceof Uint16Array ? batch.indices : new Uint16Array(batch.indices);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.index);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexArr, gl.STATIC_DRAW);
        gl.drawElements(gl.TRIANGLES, indexArr.length, gl.UNSIGNED_SHORT, 0);
      }
    } else if (backend === 'canvas2d' && ctx2dFallback) {
      ctx2dFallback.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx2dFallback.clearRect(0, 0, cssW, cssH);
      for (const batch of pose.batches) {
        const pos = batch.positions;
        const idx = batch.indices;
        ctx2dFallback.save();
        ctx2dFallback.globalAlpha = batch.opacity;
        ctx2dFallback.fillStyle = batch.fill;
        ctx2dFallback.beginPath();
        for (let i = 0; i < idx.length; i += 3) {
          const a = idx[i] * 2, b = idx[i + 1] * 2, c = idx[i + 2] * 2;
          ctx2dFallback.moveTo(pos[a] * transform.scale + transform.panX, pos[a + 1] * transform.scale + transform.panY);
          ctx2dFallback.lineTo(pos[b] * transform.scale + transform.panX, pos[b + 1] * transform.scale + transform.panY);
          ctx2dFallback.lineTo(pos[c] * transform.scale + transform.panX, pos[c + 1] * transform.scale + transform.panY);
          ctx2dFallback.closePath();
        }
        ctx2dFallback.fill();
        ctx2dFallback.restore();
      }
    }

    if (fxCtx) {
      fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fxCtx.clearRect(0, 0, cssW, cssH);
      if (pose.showLiquid && pose.liquidLevel !== null && pose.liquidLevel > 0 && pose.cavities.length) {
        let cMinY = Infinity, cMaxY = -Infinity;
        for (const cav of pose.cavities) {
          for (let i = 1; i < cav.points.length; i += 2) {
            const sy = cav.points[i] * transform.scale + transform.panY;
            if (sy < cMinY) cMinY = sy;
            if (sy > cMaxY) cMaxY = sy;
          }
        }
        if (rtFinite(cMinY) && cMaxY > cMinY) {
          const waterY = cMaxY - (cMaxY - cMinY) * pose.liquidLevel;
          fxCtx.save();
          fxCtx.beginPath();
          for (const cav of pose.cavities) {
            const pts = cav.points;
            fxCtx.moveTo(pts[0] * transform.scale + transform.panX, pts[1] * transform.scale + transform.panY);
            for (let i = 2; i < pts.length; i += 2) {
              fxCtx.lineTo(pts[i] * transform.scale + transform.panX, pts[i + 1] * transform.scale + transform.panY);
            }
            fxCtx.closePath();
          }
          fxCtx.clip();
          fxCtx.fillStyle = pose.liquidColor;
          fxCtx.globalAlpha = 0.52;
          fxCtx.fillRect(0, waterY, cssW, cMaxY - waterY + 20);
          fxCtx.strokeStyle = 'rgba(255,244,230,0.45)';
          fxCtx.lineWidth = 1.4;
          fxCtx.beginPath();
          fxCtx.moveTo(0, waterY);
          fxCtx.lineTo(cssW, waterY);
          fxCtx.stroke();
          fxCtx.restore();
        }
      }
    }

    draws += 1;
    lastDrawMs = (win.performance?.now?.() ?? Date.now()) - start;
  }

  function markDirty() {
    if (disposed || paused) return;
    dirty = true;
    if (!rafId && typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(renderFrame);
    } else if (typeof win.requestAnimationFrame !== 'function') {
      renderFrame();
    }
  }

  const onContextLost = (e) => {
    e.preventDefault();
    dropGlHandles();
    gl = null;
    degradedReason = 'webglcontextlost';
    try { ctx2dFallback = glCanvas.getContext('2d'); } catch { ctx2dFallback = null; }
    backend = ctx2dFallback ? 'canvas2d' : 'degraded';
    options.onDegrade?.(degradedReason);
    markDirty();
  };
  const onContextRestored = () => {
    if (disposed) return;
    initBackend();
    syncPackTextures();
    markDirty();
  };
  glCanvas.addEventListener?.('webglcontextlost', onContextLost, false);
  glCanvas.addEventListener?.('webglcontextrestored', onContextRestored, false);

  const activePointers = new Map();
  let lastPinchDist = 0;
  const allowZoomPan = options.allowZoomPan !== false;

  const onWheel = (e) => {
    if (!allowZoomPan || paused || disposed) return;
    e.preventDefault?.();
    const rect = stage.getBoundingClientRect?.() || { left: 0, top: 0 };
    const mx = (e.clientX || 0) - rect.left;
    const my = (e.clientY || 0) - rect.top;
    const cssW = Math.max(180, stage.clientWidth || 320);
    const cssH = Math.max(180, stage.clientHeight || 240);
    const factor = (e.deltaY || 0) < 0 ? 1.12 : 0.89;
    const nextZoom = rtClamp(cam.zoom * factor, 0.35, 6.0);
    const ratio = nextZoom / cam.zoom;
    cam.panX = mx - cssW / 2 - (mx - cssW / 2 - cam.panX) * ratio;
    cam.panY = my - cssH / 2 - (my - cssH / 2 - cam.panY) * ratio;
    cam.zoom = nextZoom;
    markDirty();
  };
  const onPointerDown = (e) => {
    if (!allowZoomPan || paused || disposed) return;
    activePointers.set(e.pointerId ?? 0, { x: e.clientX || 0, y: e.clientY || 0 });
    stage.setPointerCapture?.(e.pointerId);
    if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    }
  };
  const onPointerMove = (e) => {
    if (!allowZoomPan || paused || disposed || !activePointers.has(e.pointerId ?? 0)) return;
    const prev = activePointers.get(e.pointerId ?? 0);
    const next = { x: e.clientX || 0, y: e.clientY || 0 };
    activePointers.set(e.pointerId ?? 0, next);
    if (activePointers.size === 1) {
      cam.panX += next.x - prev.x;
      cam.panY += next.y - prev.y;
      markDirty();
    } else if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      if (lastPinchDist > 1 && dist > 1) {
        cam.zoom = rtClamp(cam.zoom * (dist / lastPinchDist), 0.35, 6.0);
        markDirty();
      }
      lastPinchDist = dist;
    }
  };
  const onPointerUp = (e) => {
    activePointers.delete(e.pointerId ?? 0);
    if (activePointers.size < 2) lastPinchDist = 0;
  };

  stage.addEventListener?.('wheel', onWheel, { passive: false });
  stage.addEventListener?.('pointerdown', onPointerDown);
  stage.addEventListener?.('pointermove', onPointerMove);
  stage.addEventListener?.('pointerup', onPointerUp);
  stage.addEventListener?.('pointercancel', onPointerUp);

  let resizeObserver = null;
  if (typeof win.ResizeObserver === 'function') {
    resizeObserver = new win.ResizeObserver(() => markDirty());
    resizeObserver.observe(stage);
  }

  initBackend();
  syncPackTextures();
  markDirty();

  return {
    setSnapshot(nextSnapshot) {
      if (disposed) return;
      snapshot = nextSnapshot || null;
      markDirty();
    },
    setView(patch) {
      if (disposed) return;
      if (patch === null) viewOverride = null;
      else viewOverride = { ...(viewOverride || {}), ...patch };
      markDirty();
    },
    setAssetPack(nextPack) {
      if (disposed) return false;
      const nextCheck = validateRuntimePack(nextPack);
      if (!nextCheck.valid) {
        throw new Error(nextCheck.issues[0]?.message || '新资产包校验失败');
      }
      pack = nextPack;
      for (const tex of glTextures.values()) { try { gl?.deleteTexture(tex); } catch {} }
      glTextures.clear();
      decodedImages.clear();
      syncPackTextures();
      cam = { zoom: 1, panX: 0, panY: 0 };
      markDirty();
      return true;
    },
    resetView() {
      cam = { zoom: 1, panX: 0, panY: 0 };
      markDirty();
    },
    resize() { markDirty(); },
    pause() {
      paused = true;
      if (rafId && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    resume() {
      if (disposed) return;
      const wasPaused = paused;
      paused = false;
      if (wasPaused || dirty) markDirty();
    },
    getDiagnostics() {
      const pose = evaluateRuntimePose(pack, snapshot, viewOverride);
      return {
        runtimeVersion: RUNTIME_VERSION,
        backend,
        degradedReason,
        paused,
        disposed,
        draws,
        lastDrawMs,
        projectName: pack.meta?.projectName || pack.anatomyVariant,
        isDefaultDemo: Boolean(pack.meta?.isDefaultDemo),
        hasHyper: Boolean(pack.rig?.hasHyper),
        batchCount: pose.batches.length,
        vertexCount: pack.budget?.vertexCount ?? pose.batches.reduce((s, b) => s + b.positions.length / 2, 0),
        triangleCount: pack.budget?.triangleCount ?? pose.batches.reduce((s, b) => s + b.indices.length / 3, 0),
        t: pose.t,
        hyperT: pose.hyperT,
        gateOpen: pose.gateOpen,
        showLiquid: pose.showLiquid,
        zoom: cam.zoom,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      paused = true;
      if (rafId && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      resizeObserver?.disconnect?.();
      resizeObserver = null;
      stage.removeEventListener?.('wheel', onWheel);
      stage.removeEventListener?.('pointerdown', onPointerDown);
      stage.removeEventListener?.('pointermove', onPointerMove);
      stage.removeEventListener?.('pointerup', onPointerUp);
      stage.removeEventListener?.('pointercancel', onPointerUp);
      glCanvas.removeEventListener?.('webglcontextlost', onContextLost, false);
      glCanvas.removeEventListener?.('webglcontextrestored', onContextRestored, false);
      dropGlHandles();
      gl = null;
      ctx2dFallback = null;
      fxCtx = null;
      decodedImages.clear();
      stage.remove?.();
    },
  };
}

const AstraPerspectiveRuntime = Object.freeze({
  RUNTIME_VERSION,
  PACK_FORMAT,
  validateRuntimePack,
  evaluateRuntimePose,
  createDefaultFrontPack,
  mount: mountAstraRuntime,
});

return { RUNTIME_VERSION, validateRuntimePack, evaluateRuntimePose, createDefaultFrontPack, AstraPerspectiveRuntime };
})();

// ---- lib/hq-perspective-host.js ----
const { PerspectiveHost } = (() => {
// Persistent WebGL/Canvas2D Runtime host for 【透视图】 slot (N1-P5).
// Survives UI drawer.innerHTML re-renders without recreating canvas/WebGL context.



const BUNDLED_PACK_B64 = 'eyJmb3JtYXQiOiJhc3RyYS1ydW50aW1lLXBhY2svMS4wIiwidmVyc2lvbiI6ImFzdHJhLXJ1bnRpbWUtcGFjay8xLjAiLCJhbmF0b215VmFyaWFudCI6ImZyb250LWRlZmF1bHQiLCJleHBvcnRlZEF0IjoiMjAyNi0xMS0yMlQwMDowMDowMC4wMDBaIiwibWV0YSI6eyJwcm9qZWN0SWQiOiJhc3RyYS1kZWZhdWx0LWZyb250LWRlbW8iLCJwcm9qZWN0TmFtZSI6Iuato+mdouWtkOWuq+ekuuS+i+W6leaooe+8iOetieW+heS9nOiAheWujOaVtOeUu+eov+imhueblu+8iSIsImhhc0h5cGVyIjp0cnVlLCJpc0RlZmF1bHREZW1vIjp0cnVlfSwidmlld3BvcnQiOnsid2lkdGgiOjEwMDAsImhlaWdodCI6OTAwfSwiZml0Qm91bmRzIjp7IngiOjExMCwieSI6MTEwLCJ3aWR0aCI6NzgwLCJoZWlnaHQiOjY0MH0sInJpZyI6eyJoYXNIeXBlciI6dHJ1ZSwiYmF0Y2hlcyI6W3siaWQiOiJjYXZpdHktdXBwZXIiLCJuYW1lIjoi5a6r6IWU6IOM5bqV77yI56S65L6L77yJIiwicGFydElkIjoiY2F2aXR5LXVwcGVyIiwicm9sZSI6ImNhdml0eSIsImxheWVyT3JkZXIiOjAsImZpbGwiOiIjNDMxZTJjIiwib3BhY2l0eSI6MC44OCwidGV4dHVyZUlkIjpudWxsLCJ0ZXh0dXJlT3BhY2l0eSI6MSwicmVwZWF0IjpmYWxzZSwidGlsZVNjYWxlIjoxLCJ1diI6WzAsMCwwLjI1LDAsMC41LDAsMC43NSwwLDEsMCwwLDAuMTI1LDAuMjUsMC4xMjUsMC41LDAuMTI1LDAuNzUsMC4xMjUsMSwwLjEyNSwwLDAuMjUsMC4yNSwwLjI1LDAuNSwwLjI1LDAuNzUsMC4yNSwxLDAuMjUsMCwwLjM3NSwwLjI1LDAuMzc1LDAuNSwwLjM3NSwwLjc1LDAuMzc1LDEsMC4zNzUsMCwwLjUsMC4yNSwwLjUsMC41LDAuNSwwLjc1LDAuNSwxLDAuNSwwLDAuNjI1LDAuMjUsMC42MjUsMC41LDAuNjI1LDAuNzUsMC42MjUsMSwwLjYyNSwwLDAuNzUsMC4yNSwwLjc1LDAuNSwwLjc1LDAuNzUsMC43NSwxLDAuNzUsMCwwLjg3NSwwLjI1LDAuODc1LDAuNSwwLjg3NSwwLjc1LDAuODc1LDEsMC44NzUsMCwxLDAuMjUsMSwwLjUsMSwwLjc1LDEsMSwxXSwiaW5kaWNlcyI6WzAsMSw2LDAsNiw1LDEsMiw3LDEsNyw2LDIsMyw4LDIsOCw3LDMsNCw5LDMsOSw4LDUsNiwxMSw1LDExLDEwLDYsNywxMiw2LDEyLDExLDcsOCwxMyw3LDEzLDEyLDgsOSwxNCw4LDE0LDEzLDEwLDExLDE2LDEwLDE2LDE1LDExLDEyLDE3LDExLDE3LDE2LDEyLDEzLDE4LDEyLDE4LDE3LDEzLDE0LDE5LDEzLDE5LDE4LDE1LDE2LDIxLDE1LDIxLDIwLDE2LDE3LDIyLDE2LDIyLDIxLDE3LDE4LDIzLDE3LDIzLDIyLDE4LDE5LDI0LDE4LDI0LDIzLDIwLDIxLDI2LDIwLDI2LDI1LDIxLDIyLDI3LDIxLDI3LDI2LDIyLDIzLDI4LDIyLDI4LDI3LDIzLDI0LDI5LDIzLDI5LDI4LDI1LDI2LDMxLDI1LDMxLDMwLDI2LDI3LDMyLDI2LDMyLDMxLDI3LDI4LDMzLDI3LDMzLDMyLDI4LDI5LDM0LDI4LDM0LDMzLDMwLDMxLDM2LDMwLDM2LDM1LDMxLDMyLDM3LDMxLDM3LDM2LDMyLDMzLDM4LDMyLDM4LDM3LDMzLDM0LDM5LDMzLDM5LDM4LDM1LDM2LDQxLDM1LDQxLDQwLDM2LDM3LDQyLDM2LDQyLDQxLDM3LDM4LDQzLDM3LDQzLDQyLDM4LDM5LDQ0LDM4LDQ0LDQzXSwidmVydGV4Q291bnQiOjQ1LCJjb3JuZXJzIjp7InJlc3RDbG9zZWQiOlszOTUsMjM1LDQ0Ny41LDIzNSw1MDAsMjM1LDU1Mi41LDIzNSw2MDUsMjM1LDQwMC4yMywyNjUsNDUwLjExLDI2NSw1MDAsMjY1LDU0OS44OSwyNjUsNTk5Ljc3LDI2NSw0MDUuNDUsMjk1LDQ1Mi43MywyOTUsNTAwLDI5NSw1NDcuMjcsMjk1LDU5NC41NSwyOTUsNDEwLjY4LDMyNSw0NTUuMzQsMzI1LDUwMCwzMjUsNTQ0LjY2LDMyNSw1ODkuMzIsMzI1LDQxNS45MSwzNTUsNDU3Ljk1LDM1NSw1MDAsMzU1LDU0Mi4wNSwzNTUsNTg0LjA5LDM1NSw0MjgsMzg1LDQ2NCwzODUsNTAwLDM4NSw1MzYsMzg1LDU3MiwzODUsNDQ0LjY3LDQxNSw0NzIuMzMsNDE1LDUwMCw0MTUsNTI3LjY3LDQxNSw1NTUuMzMsNDE1LDQ2MS4zMyw0NDUsNDgwLjY3LDQ0NSw1MDAsNDQ1LDUxOS4zMyw0NDUsNTM4LjY3LDQ0NSw0NzgsNDc1LDQ4OSw0NzUsNTAwLDQ3NSw1MTEsNDc1LDUyMiw0NzVdLCJyZXN0T3BlbiI6WzM5NSwyMzUsNDQ3LjUsMjM1LDUwMCwyMzUsNTUyLjUsMjM1LDYwNSwyMzUsNDAwLjIzLDI2NSw0NTAuMTEsMjY1LDUwMCwyNjUsNTQ5Ljg5LDI2NSw1OTkuNzcsMjY1LDQwNS40NSwyOTUsNDUyLjczLDI5NSw1MDAsMjk1LDU0Ny4yNywyOTUsNTk0LjU1LDI5NSw0MTAuNjgsMzI1LDQ1NS4zNCwzMjUsNTAwLDMyNSw1NDQuNjYsMzI1LDU4OS4zMiwzMjUsNDE1LjkxLDM1NSw0NTcuOTUsMzU1LDUwMCwzNTUsNTQyLjA1LDM1NSw1ODQuMDksMzU1LDQyOCwzODUsNDY0LDM4NSw1MDAsMzg1LDUzNiwzODUsNTcyLDM4NSw0NDQuNjcsNDE1LDQ3Mi4zMyw0MTUsNTAwLDQxNSw1MjcuNjcsNDE1LDU1NS4zMyw0MTUsNDYxLjMzLDQ0NSw0ODAuNjcsNDQ1LDUwMCw0NDUsNTE5LjMzLDQ0NSw1MzguNjcsNDQ1LDQ3OCw0NzUsNDg5LDQ3NSw1MDAsNDc1LDUxMSw0NzUsNTIyLDQ3NV0sImV4cGFuZGVkQ2xvc2VkIjpbMjgwLDE3MCwzOTAsMTcwLDUwMCwxNzAsNjEwLDE3MCw3MjAsMTcwLDI4MS44MiwyMDcuNTUsMzkwLjkxLDIwNy41NSw1MDAsMjA3LjU1LDYwOS4wOSwyMDcuNTUsNzE4LjE4LDIwNy41NSwyODMuNjQsMjQ2LjA4LDM5MS44MiwyNDYuMDgsNTAwLDI0Ni4wOCw2MDguMTgsMjQ2LjA4LDcxNi4zNiwyNDYuMDgsMjg1LjQ1LDI4NS42MiwzOTIuNzMsMjg1LjYyLDUwMCwyODUuNjIsNjA3LjI3LDI4NS42Miw3MTQuNTUsMjg1LjYyLDI4Ny4yNywzMjYuMTQsMzkzLjY0LDMyNi4xNCw1MDAsMzI2LjE0LDYwNi4zNiwzMjYuMTQsNzEyLjczLDMyNi4xNCwzMTYuNjcsMzY3LjUxLDQwOC4zMywzNjcuNTEsNTAwLDM2Ny41MSw1OTEuNjcsMzY3LjUxLDY4My4zMywzNjcuNTEsMzY0LjQ0LDQwOS41OSw0MzIuMjIsNDA5LjU5LDUwMCw0MDkuNTksNTY3Ljc4LDQwOS41OSw2MzUuNTYsNDA5LjU5LDQxMi4yMiw0NTIuMTcsNDU2LjExLDQ1Mi4xNyw1MDAsNDUyLjE3LDU0My44OSw0NTIuMTcsNTg3Ljc4LDQ1Mi4xNyw0NjAsNDk1LDQ4MCw0OTUsNTAwLDQ5NSw1MjAsNDk1LDU0MCw0OTVdLCJleHBhbmRlZE9wZW4iOlsyODAsMTcwLDM5MCwxNzAsNTAwLDE3MCw2MTAsMTcwLDcyMCwxNzAsMjgxLjgyLDIwNy41NSwzOTAuOTEsMjA3LjU1LDUwMCwyMDcuNTUsNjA5LjA5LDIwNy41NSw3MTguMTgsMjA3LjU1LDI4My42NCwyNDYuMDgsMzkxLjgyLDI0Ni4wOCw1MDAsMjQ2LjA4LDYwOC4xOCwyNDYuMDgsNzE2LjM2LDI0Ni4wOCwyODUuNDUsMjg1LjYyLDM5Mi43MywyODUuNjIsNTAwLDI4NS42Miw2MDcuMjcsMjg1LjYyLDcxNC41NSwyODUuNjIsMjg3LjI3LDMyNi4xNCwzOTMuNjQsMzI2LjE0LDUwMCwzMjYuMTQsNjA2LjM2LDMyNi4xNCw3MTIuNzMsMzI2LjE0LDMxNi42NywzNjcuNTEsNDA4LjMzLDM2Ny41MSw1MDAsMzY3LjUxLDU5MS42NywzNjcuNTEsNjgzLjMzLDM2Ny41MSwzNjQuNDQsNDA5LjU5LDQzMi4yMiw0MDkuNTksNTAwLDQwOS41OSw1NjcuNzgsNDA5LjU5LDYzNS41Niw0MDkuNTksNDEyLjIyLDQ1Mi4xNyw0NTYuMTEsNDUyLjE3LDUwMCw0NTIuMTcsNTQzLjg5LDQ1Mi4xNyw1ODcuNzgsNDUyLjE3LDQ2MCw0OTUsNDgwLDQ5NSw1MDAsNDk1LDUyMCw0OTUsNTQwLDQ5NV0sImh5cGVyQ2xvc2VkIjpbMTcwLDExNSwzMzUsMTE1LDUwMCwxMTUsNjY1LDExNSw4MzAsMTE1LDE2Ni4xNCwxNTcuODksMzMzLjA3LDE1Ny44OSw1MDAsMTU3Ljg5LDY2Ni45MywxNTcuODksODMzLjg2LDE1Ny44OSwxNjIuMjcsMjAyLjI1LDMzMS4xNCwyMDIuMjUsNTAwLDIwMi4yNSw2NjguODYsMjAyLjI1LDgzNy43MywyMDIuMjUsMTU4LjQxLDI0OC4xMiwzMjkuMiwyNDguMTIsNTAwLDI0OC4xMiw2NzAuOCwyNDguMTIsODQxLjU5LDI0OC4xMiwxNTQuNTUsMjk1LjQ1LDMyNy4yNywyOTUuNDUsNTAwLDI5NS40NSw2NzIuNzMsMjk1LjQ1LDg0NS40NSwyOTUuNDUsMjAxLjE3LDM0NC4wOCwzNTAuNTgsMzQ0LjA4LDUwMCwzNDQuMDgsNjQ5LjQyLDM0NC4wOCw3OTguODMsMzQ0LjA4LDI4MS40NCwzOTMuNzYsMzkwLjcyLDM5My43Niw1MDAsMzkzLjc2LDYwOS4yOCwzOTMuNzYsNzE4LjU2LDM5My43NiwzNjEuNzIsNDQ0LjE5LDQzMC44Niw0NDQuMTksNTAwLDQ0NC4xOSw1NjkuMTQsNDQ0LjE5LDYzOC4yOCw0NDQuMTksNDQyLDQ5NSw0NzEsNDk1LDUwMCw0OTUsNTI5LDQ5NSw1NTgsNDk1XSwiaHlwZXJPcGVuIjpbMTcwLDExNSwzMzUsMTE1LDUwMCwxMTUsNjY1LDExNSw4MzAsMTE1LDE2Ni4xNCwxNTcuODksMzMzLjA3LDE1Ny44OSw1MDAsMTU3Ljg5LDY2Ni45MywxNTcuODksODMzLjg2LDE1Ny44OSwxNjIuMjcsMjAyLjI1LDMzMS4xNCwyMDIuMjUsNTAwLDIwMi4yNSw2NjguODYsMjAyLjI1LDgzNy43MywyMDIuMjUsMTU4LjQxLDI0OC4xMiwzMjkuMiwyNDguMTIsNTAwLDI0OC4xMiw2NzAuOCwyNDguMTIsODQxLjU5LDI0OC4xMiwxNTQuNTUsMjk1LjQ1LDMyNy4yNywyOTUuNDUsNTAwLDI5NS40NSw2NzIuNzMsMjk1LjQ1LDg0NS40NSwyOTUuNDUsMjAxLjE3LDM0NC4wOCwzNTAuNTgsMzQ0LjA4LDUwMCwzNDQuMDgsNjQ5LjQyLDM0NC4wOCw3OTguODMsMzQ0LjA4LDI4MS40NCwzOTMuNzYsMzkwLjcyLDM5My43Niw1MDAsMzkzLjc2LDYwOS4yOCwzOTMuNzYsNzE4LjU2LDM5My43NiwzNjEuNzIsNDQ0LjE5LDQzMC44Niw0NDQuMTksNTAwLDQ0NC4xOSw1NjkuMTQsNDQ0LjE5LDYzOC4yOCw0NDQuMTksNDQyLDQ5NSw0NzEsNDk1LDUwMCw0OTUsNTI5LDQ5NSw1NTgsNDk1XX19LHsiaWQiOiJ3YWxsLWxlZnQiLCJuYW1lIjoi5bem5L6n5a2Q5a6r5aOB77yI56S65L6L77yJIiwicGFydElkIjoid2FsbC1sZWZ0Iiwicm9sZSI6IndhbGwiLCJsYXllck9yZGVyIjoxLCJmaWxsIjoiI2M5Nzg4ZSIsIm9wYWNpdHkiOjAuOTQsInRleHR1cmVJZCI6bnVsbCwidGV4dHVyZU9wYWNpdHkiOjEsInJlcGVhdCI6ZmFsc2UsInRpbGVTY2FsZSI6MSwidXYiOlswLDAsMC4yNSwwLDAuNSwwLDAuNzUsMCwxLDAsMCwwLjEyNSwwLjI1LDAuMTI1LDAuNSwwLjEyNSwwLjc1LDAuMTI1LDEsMC4xMjUsMCwwLjI1LDAuMjUsMC4yNSwwLjUsMC4yNSwwLjc1LDAuMjUsMSwwLjI1LDAsMC4zNzUsMC4yNSwwLjM3NSwwLjUsMC4zNzUsMC43NSwwLjM3NSwxLDAuMzc1LDAsMC41LDAuMjUsMC41LDAuNSwwLjUsMC43NSwwLjUsMSwwLjUsMCwwLjYyNSwwLjI1LDAuNjI1LDAuNSwwLjYyNSwwLjc1LDAuNjI1LDEsMC42MjUsMCwwLjc1LDAuMjUsMC43NSwwLjUsMC43NSwwLjc1LDAuNzUsMSwwLjc1LDAsMC44NzUsMC4yNSwwLjg3NSwwLjUsMC44NzUsMC43NSwwLjg3NSwxLDAuODc1LDAsMSwwLjI1LDEsMC41LDEsMC43NSwxLDEsMV0sImluZGljZXMiOlswLDEsNiwwLDYsNSwxLDIsNywxLDcsNiwyLDMsOCwyLDgsNywzLDQsOSwzLDksOCw1LDYsMTEsNSwxMSwxMCw2LDcsMTIsNiwxMiwxMSw3LDgsMTMsNywxMywxMiw4LDksMTQsOCwxNCwxMywxMCwxMSwxNiwxMCwxNiwxNSwxMSwxMiwxNywxMSwxNywxNiwxMiwxMywxOCwxMiwxOCwxNywxMywxNCwxOSwxMywxOSwxOCwxNSwxNiwyMSwxNSwyMSwyMCwxNiwxNywyMiwxNiwyMiwyMSwxNywxOCwyMywxNywyMywyMiwxOCwxOSwyNCwxOCwyNCwyMywyMCwyMSwyNiwyMCwyNiwyNSwyMSwyMiwyNywyMSwyNywyNiwyMiwyMywyOCwyMiwyOCwyNywyMywyNCwyOSwyMywyOSwyOCwyNSwyNiwzMSwyNSwzMSwzMCwyNiwyNywzMiwyNiwzMiwzMSwyNywyOCwzMywyNywzMywzMiwyOCwyOSwzNCwyOCwzNCwzMywzMCwzMSwzNiwzMCwzNiwzNSwzMSwzMiwzNywzMSwzNywzNiwzMiwzMywzOCwzMiwzOCwzNywzMywzNCwzOSwzMywzOSwzOCwzNSwzNiw0MSwzNSw0MSw0MCwzNiwzNyw0MiwzNiw0Miw0MSwzNywzOCw0MywzNyw0Myw0MiwzOCwzOSw0NCwzOCw0NCw0M10sInZlcnRleENvdW50Ijo0NSwiY29ybmVycyI6eyJyZXN0Q2xvc2VkIjpbMzQ5LjQsMjE3LDM2MC44LDIyMS41LDM3Mi4yLDIyNiwzODMuNiwyMzAuNSwzOTUsMjM1LDM1NS41MywyNTguMjUsMzY2LjcsMjU5Ljk0LDM3Ny44OCwyNjEuNjMsMzg5LjA1LDI2My4zMSw0MDAuMjMsMjY1LDM2MS42NSwyOTUsMzcyLjYsMjk1LDM4My41NSwyOTUsMzk0LjUsMjk1LDQwNS40NSwyOTUsMzY3Ljc4LDMyNSwzNzguNTEsMzI1LDM4OS4yMywzMjUsMzk5Ljk2LDMyNSw0MTAuNjgsMzI1LDM3My45MSwzNTUsMzg0LjQxLDM1NSwzOTQuOTEsMzU1LDQwNS40MSwzNTUsNDE1LjkxLDM1NSwzODYuOSwzODUsMzk3LjE3LDM4NSw0MDcuNDUsMzg1LDQxNy43MywzODUsNDI4LDM4NSw0MDQuNDcsNDE1LDQxNC41Miw0MTUsNDI0LjU3LDQxNSw0MzQuNjIsNDE1LDQ0NC42Nyw0MTUsNDIyLjAzLDQ0NSw0MzEuODYsNDQ1LDQ0MS42OCw0NDUsNDUxLjUxLDQ0NSw0NjEuMzMsNDQ1LDQzOS42LDQ3NSw0NDkuMiw0NzUsNDU4LjgsNDc1LDQ2OC40LDQ3NSw0NzgsNDc1XSwicmVzdE9wZW4iOlszNDkuNCwyMTcsMzYwLjgsMjIxLjUsMzcyLjIsMjI2LDM4My42LDIzMC41LDM5NSwyMzUsMzU1LjUzLDI1OC4yNSwzNjYuNywyNTkuOTQsMzc3Ljg4LDI2MS42MywzODkuMDUsMjYzLjMxLDQwMC4yMywyNjUsMzYxLjY1LDI5NSwzNzIuNiwyOTUsMzgzLjU1LDI5NSwzOTQuNSwyOTUsNDA1LjQ1LDI5NSwzNjcuNzgsMzI1LDM3OC41MSwzMjUsMzg5LjIzLDMyNSwzOTkuOTYsMzI1LDQxMC42OCwzMjUsMzczLjkxLDM1NSwzODQuNDEsMzU1LDM5NC45MSwzNTUsNDA1LjQxLDM1NSw0MTUuOTEsMzU1LDM4Ni45LDM4NSwzOTcuMTcsMzg1LDQwNy40NSwzODUsNDE3LjczLDM4NSw0MjgsMzg1LDQwNC40Nyw0MTUsNDE0LjUyLDQxNSw0MjQuNTcsNDE1LDQzNC42Miw0MTUsNDQ0LjY3LDQxNSw0MjIuMDMsNDQ1LDQzMS44Niw0NDUsNDQxLjY4LDQ0NSw0NTEuNTEsNDQ1LDQ2MS4zMyw0NDUsNDM5LjYsNDc1LDQ0OS4yLDQ3NSw0NTguOCw0NzUsNDY4LjQsNDc1LDQ3OCw0NzVdLCJleHBhbmRlZENsb3NlZCI6WzI0NS44LDE1MiwyNTQuMzUsMTU2LjUsMjYyLjksMTYxLDI3MS40NSwxNjUuNSwyODAsMTcwLDI0OC4yOSwyMDAuOCwyNTYuNjcsMjAyLjQ5LDI2NS4wNiwyMDQuMTgsMjczLjQ0LDIwNS44NiwyODEuODIsMjA3LjU1LDI1MC43OSwyNDYuMDgsMjU5LDI0Ni4wOCwyNjcuMjEsMjQ2LjA4LDI3NS40MiwyNDYuMDgsMjgzLjY0LDI0Ni4wOCwyNTMuMjgsMjg1LjYyLDI2MS4zMiwyODUuNjIsMjY5LjM3LDI4NS42MiwyNzcuNDEsMjg1LjYyLDI4NS40NSwyODUuNjIsMjU1Ljc3LDMyNi4xNCwyNjMuNjUsMzI2LjE0LDI3MS41MiwzMjYuMTQsMjc5LjQsMzI2LjE0LDI4Ny4yNywzMjYuMTQsMjg1Ljg0LDM2Ny41MSwyOTMuNTUsMzY3LjUxLDMwMS4yNSwzNjcuNTEsMzA4Ljk2LDM2Ny41MSwzMTYuNjcsMzY3LjUxLDMzNC4yOSw0MDkuNTksMzQxLjgzLDQwOS41OSwzNDkuMzcsNDA5LjU5LDM1Ni45MSw0MDkuNTksMzY0LjQ0LDQwOS41OSwzODIuNzUsNDUyLjE3LDM5MC4xMiw0NTIuMTcsMzk3LjQ4LDQ1Mi4xNyw0MDQuODUsNDUyLjE3LDQxMi4yMiw0NTIuMTcsNDMxLjIsNDk1LDQzOC40LDQ5NSw0NDUuNiw0OTUsNDUyLjgsNDk1LDQ2MCw0OTVdLCJleHBhbmRlZE9wZW4iOlsyNDUuOCwxNTIsMjU0LjM1LDE1Ni41LDI2Mi45LDE2MSwyNzEuNDUsMTY1LjUsMjgwLDE3MCwyNDguMjksMjAwLjgsMjU2LjY3LDIwMi40OSwyNjUuMDYsMjA0LjE4LDI3My40NCwyMDUuODYsMjgxLjgyLDIwNy41NSwyNTAuNzksMjQ2LjA4LDI1OSwyNDYuMDgsMjY3LjIxLDI0Ni4wOCwyNzUuNDIsMjQ2LjA4LDI4My42NCwyNDYuMDgsMjUzLjI4LDI4NS42MiwyNjEuMzIsMjg1LjYyLDI2OS4zNywyODUuNjIsMjc3LjQxLDI4NS42MiwyODUuNDUsMjg1LjYyLDI1NS43NywzMjYuMTQsMjYzLjY1LDMyNi4xNCwyNzEuNTIsMzI2LjE0LDI3OS40LDMyNi4xNCwyODcuMjcsMzI2LjE0LDI4NS44NCwzNjcuNTEsMjkzLjU1LDM2Ny41MSwzMDEuMjUsMzY3LjUxLDMwOC45NiwzNjcuNTEsMzE2LjY3LDM2Ny41MSwzMzQuMjksNDA5LjU5LDM0MS44Myw0MDkuNTksMzQ5LjM3LDQwOS41OSwzNTYuOTEsNDA5LjU5LDM2NC40NCw0MDkuNTksMzgyLjc1LDQ1Mi4xNywzOTAuMTIsNDUyLjE3LDM5Ny40OCw0NTIuMTcsNDA0Ljg1LDQ1Mi4xNyw0MTIuMjIsNDUyLjE3LDQzMS4yLDQ5NSw0MzguNCw0OTUsNDQ1LjYsNDk1LDQ1Mi44LDQ5NSw0NjAsNDk1XSwiaHlwZXJDbG9zZWQiOlsxNDUuMyw5NywxNTEuNDgsMTAxLjUsMTU3LjY1LDEwNiwxNjMuODIsMTEwLjUsMTcwLDExNSwxNDEuOTIsMTUxLjE0LDE0Ny45OCwxNTIuODMsMTU0LjAzLDE1NC41MiwxNjAuMDgsMTU2LjIsMTY2LjE0LDE1Ny44OSwxMzguNTUsMjAyLjI1LDE0NC40OCwyMDIuMjUsMTUwLjQxLDIwMi4yNSwxNTYuMzQsMjAyLjI1LDE2Mi4yNywyMDIuMjUsMTM1LjE3LDI0OC4xMiwxNDAuOTgsMjQ4LjEyLDE0Ni43OSwyNDguMTIsMTUyLjYsMjQ4LjEyLDE1OC40MSwyNDguMTIsMTMxLjgsMjk1LjQ1LDEzNy40OCwyOTUuNDUsMTQzLjE3LDI5NS40NSwxNDguODYsMjk1LjQ1LDE1NC41NSwyOTUuNDUsMTc4LjksMzQ0LjA4LDE4NC40NywzNDQuMDgsMTkwLjA0LDM0NC4wOCwxOTUuNiwzNDQuMDgsMjAxLjE3LDM0NC4wOCwyNTkuNjcsMzkzLjc2LDI2NS4xMSwzOTMuNzYsMjcwLjU2LDM5My43NiwyNzYsMzkzLjc2LDI4MS40NCwzOTMuNzYsMzQwLjQzLDQ0NC4xOSwzNDUuNzYsNDQ0LjE5LDM1MS4wOCw0NDQuMTksMzU2LjQsNDQ0LjE5LDM2MS43Miw0NDQuMTksNDIxLjIsNDk1LDQyNi40LDQ5NSw0MzEuNiw0OTUsNDM2LjgsNDk1LDQ0Miw0OTVdLCJoeXBlck9wZW4iOlsxNDUuMyw5NywxNTEuNDgsMTAxLjUsMTU3LjY1LDEwNiwxNjMuODIsMTEwLjUsMTcwLDExNSwxNDEuOTIsMTUxLjE0LDE0Ny45OCwxNTIuODMsMTU0LjAzLDE1NC41MiwxNjAuMDgsMTU2LjIsMTY2LjE0LDE1Ny44OSwxMzguNTUsMjAyLjI1LDE0NC40OCwyMDIuMjUsMTUwLjQxLDIwMi4yNSwxNTYuMzQsMjAyLjI1LDE2Mi4yNywyMDIuMjUsMTM1LjE3LDI0OC4xMiwxNDAuOTgsMjQ4LjEyLDE0Ni43OSwyNDguMTIsMTUyLjYsMjQ4LjEyLDE1OC40MSwyNDguMTIsMTMxLjgsMjk1LjQ1LDEzNy40OCwyOTUuNDUsMTQzLjE3LDI5NS40NSwxNDguODYsMjk1LjQ1LDE1NC41NSwyOTUuNDUsMTc4LjksMzQ0LjA4LDE4NC40NywzNDQuMDgsMTkwLjA0LDM0NC4wOCwxOTUuNiwzNDQuMDgsMjAxLjE3LDM0NC4wOCwyNTkuNjcsMzkzLjc2LDI2NS4xMSwzOTMuNzYsMjcwLjU2LDM5My43NiwyNzYsMzkzLjc2LDI4MS40NCwzOTMuNzYsMzQwLjQzLDQ0NC4xOSwzNDUuNzYsNDQ0LjE5LDM1MS4wOCw0NDQuMTksMzU2LjQsNDQ0LjE5LDM2MS43Miw0NDQuMTksNDIxLjIsNDk1LDQyNi40LDQ5NSw0MzEuNiw0OTUsNDM2LjgsNDk1LDQ0Miw0OTVdfX0seyJpZCI6IndhbGwtcmlnaHQiLCJuYW1lIjoi5Y+z5L6n5a2Q5a6r5aOB77yI56S65L6L77yJIiwicGFydElkIjoid2FsbC1yaWdodCIsInJvbGUiOiJ3YWxsIiwibGF5ZXJPcmRlciI6MiwiZmlsbCI6IiNjOTc4OGUiLCJvcGFjaXR5IjowLjk0LCJ0ZXh0dXJlSWQiOm51bGwsInRleHR1cmVPcGFjaXR5IjoxLCJyZXBlYXQiOmZhbHNlLCJ0aWxlU2NhbGUiOjEsInV2IjpbMCwwLDAuMjUsMCwwLjUsMCwwLjc1LDAsMSwwLDAsMC4xMjUsMC4yNSwwLjEyNSwwLjUsMC4xMjUsMC43NSwwLjEyNSwxLDAuMTI1LDAsMC4yNSwwLjI1LDAuMjUsMC41LDAuMjUsMC43NSwwLjI1LDEsMC4yNSwwLDAuMzc1LDAuMjUsMC4zNzUsMC41LDAuMzc1LDAuNzUsMC4zNzUsMSwwLjM3NSwwLDAuNSwwLjI1LDAuNSwwLjUsMC41LDAuNzUsMC41LDEsMC41LDAsMC42MjUsMC4yNSwwLjYyNSwwLjUsMC42MjUsMC43NSwwLjYyNSwxLDAuNjI1LDAsMC43NSwwLjI1LDAuNzUsMC41LDAuNzUsMC43NSwwLjc1LDEsMC43NSwwLDAuODc1LDAuMjUsMC44NzUsMC41LDAuODc1LDAuNzUsMC44NzUsMSwwLjg3NSwwLDEsMC4yNSwxLDAuNSwxLDAuNzUsMSwxLDFdLCJpbmRpY2VzIjpbMCwxLDYsMCw2LDUsMSwyLDcsMSw3LDYsMiwzLDgsMiw4LDcsMyw0LDksMyw5LDgsNSw2LDExLDUsMTEsMTAsNiw3LDEyLDYsMTIsMTEsNyw4LDEzLDcsMTMsMTIsOCw5LDE0LDgsMTQsMTMsMTAsMTEsMTYsMTAsMTYsMTUsMTEsMTIsMTcsMTEsMTcsMTYsMTIsMTMsMTgsMTIsMTgsMTcsMTMsMTQsMTksMTMsMTksMTgsMTUsMTYsMjEsMTUsMjEsMjAsMTYsMTcsMjIsMTYsMjIsMjEsMTcsMTgsMjMsMTcsMjMsMjIsMTgsMTksMjQsMTgsMjQsMjMsMjAsMjEsMjYsMjAsMjYsMjUsMjEsMjIsMjcsMjEsMjcsMjYsMjIsMjMsMjgsMjIsMjgsMjcsMjMsMjQsMjksMjMsMjksMjgsMjUsMjYsMzEsMjUsMzEsMzAsMjYsMjcsMzIsMjYsMzIsMzEsMjcsMjgsMzMsMjcsMzMsMzIsMjgsMjksMzQsMjgsMzQsMzMsMzAsMzEsMzYsMzAsMzYsMzUsMzEsMzIsMzcsMzEsMzcsMzYsMzIsMzMsMzgsMzIsMzgsMzcsMzMsMzQsMzksMzMsMzksMzgsMzUsMzYsNDEsMzUsNDEsNDAsMzYsMzcsNDIsMzYsNDIsNDEsMzcsMzgsNDMsMzcsNDMsNDIsMzgsMzksNDQsMzgsNDQsNDNdLCJ2ZXJ0ZXhDb3VudCI6NDUsImNvcm5lcnMiOnsicmVzdENsb3NlZCI6WzYwNSwyMzUsNjE2LjQsMjMwLjUsNjI3LjgsMjI2LDYzOS4yLDIyMS41LDY1MC42LDIxNyw1OTkuNzcsMjY1LDYxMC45NSwyNjMuMzEsNjIyLjEyLDI2MS42Myw2MzMuMywyNTkuOTQsNjQ0LjQ3LDI1OC4yNSw1OTQuNTUsMjk1LDYwNS41LDI5NSw2MTYuNDUsMjk1LDYyNy40LDI5NSw2MzguMzUsMjk1LDU4OS4zMiwzMjUsNjAwLjA0LDMyNSw2MTAuNzcsMzI1LDYyMS40OSwzMjUsNjMyLjIyLDMyNSw1ODQuMDksMzU1LDU5NC41OSwzNTUsNjA1LjA5LDM1NSw2MTUuNTksMzU1LDYyNi4wOSwzNTUsNTcyLDM4NSw1ODIuMjgsMzg1LDU5Mi41NSwzODUsNjAyLjgzLDM4NSw2MTMuMSwzODUsNTU1LjMzLDQxNSw1NjUuMzgsNDE1LDU3NS40Myw0MTUsNTg1LjQ4LDQxNSw1OTUuNTMsNDE1LDUzOC42Nyw0NDUsNTQ4LjQ5LDQ0NSw1NTguMzIsNDQ1LDU2OC4xNCw0NDUsNTc3Ljk3LDQ0NSw1MjIsNDc1LDUzMS42LDQ3NSw1NDEuMiw0NzUsNTUwLjgsNDc1LDU2MC40LDQ3NV0sInJlc3RPcGVuIjpbNjA1LDIzNSw2MTYuNCwyMzAuNSw2MjcuOCwyMjYsNjM5LjIsMjIxLjUsNjUwLjYsMjE3LDU5OS43NywyNjUsNjEwLjk1LDI2My4zMSw2MjIuMTIsMjYxLjYzLDYzMy4zLDI1OS45NCw2NDQuNDcsMjU4LjI1LDU5NC41NSwyOTUsNjA1LjUsMjk1LDYxNi40NSwyOTUsNjI3LjQsMjk1LDYzOC4zNSwyOTUsNTg5LjMyLDMyNSw2MDAuMDQsMzI1LDYxMC43NywzMjUsNjIxLjQ5LDMyNSw2MzIuMjIsMzI1LDU4NC4wOSwzNTUsNTk0LjU5LDM1NSw2MDUuMDksMzU1LDYxNS41OSwzNTUsNjI2LjA5LDM1NSw1NzIsMzg1LDU4Mi4yOCwzODUsNTkyLjU1LDM4NSw2MDIuODMsMzg1LDYxMy4xLDM4NSw1NTUuMzMsNDE1LDU2NS4zOCw0MTUsNTc1LjQzLDQxNSw1ODUuNDgsNDE1LDU5NS41Myw0MTUsNTM4LjY3LDQ0NSw1NDguNDksNDQ1LDU1OC4zMiw0NDUsNTY4LjE0LDQ0NSw1NzcuOTcsNDQ1LDUyMiw0NzUsNTMxLjYsNDc1LDU0MS4yLDQ3NSw1NTAuOCw0NzUsNTYwLjQsNDc1XSwiZXhwYW5kZWRDbG9zZWQiOls3MjAsMTcwLDcyOC41NSwxNjUuNSw3MzcuMSwxNjEsNzQ1LjY1LDE1Ni41LDc1NC4yLDE1Miw3MTguMTgsMjA3LjU1LDcyNi41NiwyMDUuODYsNzM0Ljk0LDIwNC4xOCw3NDMuMzMsMjAyLjQ5LDc1MS43MSwyMDAuOCw3MTYuMzYsMjQ2LjA4LDcyNC41OCwyNDYuMDgsNzMyLjc5LDI0Ni4wOCw3NDEsMjQ2LjA4LDc0OS4yMSwyNDYuMDgsNzE0LjU1LDI4NS42Miw3MjIuNTksMjg1LjYyLDczMC42MywyODUuNjIsNzM4LjY4LDI4NS42Miw3NDYuNzIsMjg1LjYyLDcxMi43MywzMjYuMTQsNzIwLjYsMzI2LjE0LDcyOC40OCwzMjYuMTQsNzM2LjM1LDMyNi4xNCw3NDQuMjMsMzI2LjE0LDY4My4zMywzNjcuNTEsNjkxLjA0LDM2Ny41MSw2OTguNzUsMzY3LjUxLDcwNi40NSwzNjcuNTEsNzE0LjE2LDM2Ny41MSw2MzUuNTYsNDA5LjU5LDY0My4wOSw0MDkuNTksNjUwLjYzLDQwOS41OSw2NTguMTcsNDA5LjU5LDY2NS43MSw0MDkuNTksNTg3Ljc4LDQ1Mi4xNyw1OTUuMTUsNDUyLjE3LDYwMi41Miw0NTIuMTcsNjA5Ljg4LDQ1Mi4xNyw2MTcuMjUsNDUyLjE3LDU0MCw0OTUsNTQ3LjIsNDk1LDU1NC40LDQ5NSw1NjEuNiw0OTUsNTY4LjgsNDk1XSwiZXhwYW5kZWRPcGVuIjpbNzIwLDE3MCw3MjguNTUsMTY1LjUsNzM3LjEsMTYxLDc0NS42NSwxNTYuNSw3NTQuMiwxNTIsNzE4LjE4LDIwNy41NSw3MjYuNTYsMjA1Ljg2LDczNC45NCwyMDQuMTgsNzQzLjMzLDIwMi40OSw3NTEuNzEsMjAwLjgsNzE2LjM2LDI0Ni4wOCw3MjQuNTgsMjQ2LjA4LDczMi43OSwyNDYuMDgsNzQxLDI0Ni4wOCw3NDkuMjEsMjQ2LjA4LDcxNC41NSwyODUuNjIsNzIyLjU5LDI4NS42Miw3MzAuNjMsMjg1LjYyLDczOC42OCwyODUuNjIsNzQ2LjcyLDI4NS42Miw3MTIuNzMsMzI2LjE0LDcyMC42LDMyNi4xNCw3MjguNDgsMzI2LjE0LDczNi4zNSwzMjYuMTQsNzQ0LjIzLDMyNi4xNCw2ODMuMzMsMzY3LjUxLDY5MS4wNCwzNjcuNTEsNjk4Ljc1LDM2Ny41MSw3MDYuNDUsMzY3LjUxLDcxNC4xNiwzNjcuNTEsNjM1LjU2LDQwOS41OSw2NDMuMDksNDA5LjU5LDY1MC42Myw0MDkuNTksNjU4LjE3LDQwOS41OSw2NjUuNzEsNDA5LjU5LDU4Ny43OCw0NTIuMTcsNTk1LjE1LDQ1Mi4xNyw2MDIuNTIsNDUyLjE3LDYwOS44OCw0NTIuMTcsNjE3LjI1LDQ1Mi4xNyw1NDAsNDk1LDU0Ny4yLDQ5NSw1NTQuNCw0OTUsNTYxLjYsNDk1LDU2OC44LDQ5NV0sImh5cGVyQ2xvc2VkIjpbODMwLDExNSw4MzYuMTgsMTEwLjUsODQyLjM1LDEwNiw4NDguNTMsMTAxLjUsODU0LjcsOTcsODMzLjg2LDE1Ny44OSw4MzkuOTIsMTU2LjIsODQ1Ljk3LDE1NC41Miw4NTIuMDIsMTUyLjgzLDg1OC4wOCwxNTEuMTQsODM3LjczLDIwMi4yNSw4NDMuNjYsMjAyLjI1LDg0OS41OSwyMDIuMjUsODU1LjUyLDIwMi4yNSw4NjEuNDUsMjAyLjI1LDg0MS41OSwyNDguMTIsODQ3LjQsMjQ4LjEyLDg1My4yMSwyNDguMTIsODU5LjAyLDI0OC4xMiw4NjQuODMsMjQ4LjEyLDg0NS40NSwyOTUuNDUsODUxLjE0LDI5NS40NSw4NTYuODMsMjk1LjQ1LDg2Mi41MiwyOTUuNDUsODY4LjIsMjk1LjQ1LDc5OC44MywzNDQuMDgsODA0LjQsMzQ0LjA4LDgwOS45NiwzNDQuMDgsODE1LjUzLDM0NC4wOCw4MjEuMSwzNDQuMDgsNzE4LjU2LDM5My43Niw3MjQsMzkzLjc2LDcyOS40NCwzOTMuNzYsNzM0Ljg5LDM5My43Niw3NDAuMzMsMzkzLjc2LDYzOC4yOCw0NDQuMTksNjQzLjYsNDQ0LjE5LDY0OC45Miw0NDQuMTksNjU0LjI0LDQ0NC4xOSw2NTkuNTcsNDQ0LjE5LDU1OCw0OTUsNTYzLjIsNDk1LDU2OC40LDQ5NSw1NzMuNiw0OTUsNTc4LjgsNDk1XSwiaHlwZXJPcGVuIjpbODMwLDExNSw4MzYuMTgsMTEwLjUsODQyLjM1LDEwNiw4NDguNTMsMTAxLjUsODU0LjcsOTcsODMzLjg2LDE1Ny44OSw4MzkuOTIsMTU2LjIsODQ1Ljk3LDE1NC41Miw4NTIuMDIsMTUyLjgzLDg1OC4wOCwxNTEuMTQsODM3LjczLDIwMi4yNSw4NDMuNjYsMjAyLjI1LDg0OS41OSwyMDIuMjUsODU1LjUyLDIwMi4yNSw4NjEuNDUsMjAyLjI1LDg0MS41OSwyNDguMTIsODQ3LjQsMjQ4LjEyLDg1My4yMSwyNDguMTIsODU5LjAyLDI0OC4xMiw4NjQuODMsMjQ4LjEyLDg0NS40NSwyOTUuNDUsODUxLjE0LDI5NS40NSw4NTYuODMsMjk1LjQ1LDg2Mi41MiwyOTUuNDUsODY4LjIsMjk1LjQ1LDc5OC44MywzNDQuMDgsODA0LjQsMzQ0LjA4LDgwOS45NiwzNDQuMDgsODE1LjUzLDM0NC4wOCw4MjEuMSwzNDQuMDgsNzE4LjU2LDM5My43Niw3MjQsMzkzLjc2LDcyOS40NCwzOTMuNzYsNzM0Ljg5LDM5My43Niw3NDAuMzMsMzkzLjc2LDYzOC4yOCw0NDQuMTksNjQzLjYsNDQ0LjE5LDY0OC45Miw0NDQuMTksNjU0LjI0LDQ0NC4xOSw2NTkuNTcsNDQ0LjE5LDU1OCw0OTUsNTYzLjIsNDk1LDU2OC40LDQ5NSw1NzMuNiw0OTUsNTc4LjgsNDk1XX19LHsiaWQiOiJ3YWxsLWZ1bmR1cyIsIm5hbWUiOiLlrqvlupXnqbnpobbvvIjnpLrkvovvvIkiLCJwYXJ0SWQiOiJ3YWxsLWZ1bmR1cyIsInJvbGUiOiJ3YWxsIiwibGF5ZXJPcmRlciI6MywiZmlsbCI6IiNiODYzN2EiLCJvcGFjaXR5IjowLjk2LCJ0ZXh0dXJlSWQiOm51bGwsInRleHR1cmVPcGFjaXR5IjoxLCJyZXBlYXQiOmZhbHNlLCJ0aWxlU2NhbGUiOjEsInV2IjpbMCwwLDAuMjUsMCwwLjUsMCwwLjc1LDAsMSwwLDAsMC4xMjUsMC4yNSwwLjEyNSwwLjUsMC4xMjUsMC43NSwwLjEyNSwxLDAuMTI1LDAsMC4yNSwwLjI1LDAuMjUsMC41LDAuMjUsMC43NSwwLjI1LDEsMC4yNSwwLDAuMzc1LDAuMjUsMC4zNzUsMC41LDAuMzc1LDAuNzUsMC4zNzUsMSwwLjM3NSwwLDAuNSwwLjI1LDAuNSwwLjUsMC41LDAuNzUsMC41LDEsMC41LDAsMC42MjUsMC4yNSwwLjYyNSwwLjUsMC42MjUsMC43NSwwLjYyNSwxLDAuNjI1LDAsMC43NSwwLjI1LDAuNzUsMC41LDAuNzUsMC43NSwwLjc1LDEsMC43NSwwLDAuODc1LDAuMjUsMC44NzUsMC41LDAuODc1LDAuNzUsMC44NzUsMSwwLjg3NSwwLDEsMC4yNSwxLDAuNSwxLDAuNzUsMSwxLDFdLCJpbmRpY2VzIjpbMCwxLDYsMCw2LDUsMSwyLDcsMSw3LDYsMiwzLDgsMiw4LDcsMyw0LDksMyw5LDgsNSw2LDExLDUsMTEsMTAsNiw3LDEyLDYsMTIsMTEsNyw4LDEzLDcsMTMsMTIsOCw5LDE0LDgsMTQsMTMsMTAsMTEsMTYsMTAsMTYsMTUsMTEsMTIsMTcsMTEsMTcsMTYsMTIsMTMsMTgsMTIsMTgsMTcsMTMsMTQsMTksMTMsMTksMTgsMTUsMTYsMjEsMTUsMjEsMjAsMTYsMTcsMjIsMTYsMjIsMjEsMTcsMTgsMjMsMTcsMjMsMjIsMTgsMTksMjQsMTgsMjQsMjMsMjAsMjEsMjYsMjAsMjYsMjUsMjEsMjIsMjcsMjEsMjcsMjYsMjIsMjMsMjgsMjIsMjgsMjcsMjMsMjQsMjksMjMsMjksMjgsMjUsMjYsMzEsMjUsMzEsMzAsMjYsMjcsMzIsMjYsMzIsMzEsMjcsMjgsMzMsMjcsMzMsMzIsMjgsMjksMzQsMjgsMzQsMzMsMzAsMzEsMzYsMzAsMzYsMzUsMzEsMzIsMzcsMzEsMzcsMzYsMzIsMzMsMzgsMzIsMzgsMzcsMzMsMzQsMzksMzMsMzksMzgsMzUsMzYsNDEsMzUsNDEsNDAsMzYsMzcsNDIsMzYsNDIsNDEsMzcsMzgsNDMsMzcsNDMsNDIsMzgsMzksNDQsMzgsNDQsNDNdLCJ2ZXJ0ZXhDb3VudCI6NDUsImNvcm5lcnMiOnsicmVzdENsb3NlZCI6WzM1MS42OCwxODEsMzUxLjY4LDE5NC41LDM1MS42OCwyMDgsMzUxLjY4LDIyMS41LDM1MS42OCwyMzUsMzg4Ljc2LDE3OS40NywzODguNzYsMTk0LjY5LDM4OC43NiwyMDkuOTEsMzg4Ljc2LDIyNS4xNCwzODguNzYsMjQwLjM2LDQyNS44NCwxNzguMTcsNDI1Ljg0LDE5NC44NSw0MjUuODQsMjExLjU0LDQyNS44NCwyMjguMjIsNDI1Ljg0LDI0NC45LDQ2Mi45MiwxNzcuMyw0NjIuOTIsMTk0Ljk2LDQ2Mi45MiwyMTIuNjIsNDYyLjkyLDIzMC4yOCw0NjIuOTIsMjQ3LjkzLDUwMCwxNzcsNTAwLDE5NSw1MDAsMjEzLDUwMCwyMzEsNTAwLDI0OSw1MzcuMDgsMTc3LjMsNTM3LjA4LDE5NC45Niw1MzcuMDgsMjEyLjYyLDUzNy4wOCwyMzAuMjgsNTM3LjA4LDI0Ny45Myw1NzQuMTYsMTc4LjE3LDU3NC4xNiwxOTQuODUsNTc0LjE2LDIxMS41NCw1NzQuMTYsMjI4LjIyLDU3NC4xNiwyNDQuOSw2MTEuMjQsMTc5LjQ3LDYxMS4yNCwxOTQuNjksNjExLjI0LDIwOS45MSw2MTEuMjQsMjI1LjE0LDYxMS4yNCwyNDAuMzYsNjQ4LjMyLDE4MSw2NDguMzIsMTk0LjUsNjQ4LjMyLDIwOCw2NDguMzIsMjIxLjUsNjQ4LjMyLDIzNV0sInJlc3RPcGVuIjpbMzUxLjY4LDE4MSwzNTEuNjgsMTk0LjUsMzUxLjY4LDIwOCwzNTEuNjgsMjIxLjUsMzUxLjY4LDIzNSwzODguNzYsMTc5LjQ3LDM4OC43NiwxOTQuNjksMzg4Ljc2LDIwOS45MSwzODguNzYsMjI1LjE0LDM4OC43NiwyNDAuMzYsNDI1Ljg0LDE3OC4xNyw0MjUuODQsMTk0Ljg1LDQyNS44NCwyMTEuNTQsNDI1Ljg0LDIyOC4yMiw0MjUuODQsMjQ0LjksNDYyLjkyLDE3Ny4zLDQ2Mi45MiwxOTQuOTYsNDYyLjkyLDIxMi42Miw0NjIuOTIsMjMwLjI4LDQ2Mi45MiwyNDcuOTMsNTAwLDE3Nyw1MDAsMTk1LDUwMCwyMTMsNTAwLDIzMSw1MDAsMjQ5LDUzNy4wOCwxNzcuMyw1MzcuMDgsMTk0Ljk2LDUzNy4wOCwyMTIuNjIsNTM3LjA4LDIzMC4yOCw1MzcuMDgsMjQ3LjkzLDU3NC4xNiwxNzguMTcsNTc0LjE2LDE5NC44NSw1NzQuMTYsMjExLjU0LDU3NC4xNiwyMjguMjIsNTc0LjE2LDI0NC45LDYxMS4yNCwxNzkuNDcsNjExLjI0LDE5NC42OSw2MTEuMjQsMjA5LjkxLDYxMS4yNCwyMjUuMTQsNjExLjI0LDI0MC4zNiw2NDguMzIsMTgxLDY0OC4zMiwxOTQuNSw2NDguMzIsMjA4LDY0OC4zMiwyMjEuNSw2NDguMzIsMjM1XSwiZXhwYW5kZWRDbG9zZWQiOlsyNDcuNTEsMTI4LDI0Ny41MSwxMzguNSwyNDcuNTEsMTQ5LDI0Ny41MSwxNTkuNSwyNDcuNTEsMTcwLDMxMC42MywxMjYuNDcsMzEwLjYzLDEzOC42OSwzMTAuNjMsMTUwLjkxLDMxMC42MywxNjMuMTQsMzEwLjYzLDE3NS4zNiwzNzMuNzYsMTI1LjE3LDM3My43NiwxMzguODUsMzczLjc2LDE1Mi41NCwzNzMuNzYsMTY2LjIyLDM3My43NiwxNzkuOSw0MzYuODgsMTI0LjMsNDM2Ljg4LDEzOC45Niw0MzYuODgsMTUzLjYyLDQzNi44OCwxNjguMjgsNDM2Ljg4LDE4Mi45Myw1MDAsMTI0LDUwMCwxMzksNTAwLDE1NCw1MDAsMTY5LDUwMCwxODQsNTYzLjEyLDEyNC4zLDU2My4xMiwxMzguOTYsNTYzLjEyLDE1My42Miw1NjMuMTIsMTY4LjI4LDU2My4xMiwxODIuOTMsNjI2LjI1LDEyNS4xNyw2MjYuMjUsMTM4Ljg1LDYyNi4yNSwxNTIuNTQsNjI2LjI1LDE2Ni4yMiw2MjYuMjUsMTc5LjksNjg5LjM3LDEyNi40Nyw2ODkuMzcsMTM4LjY5LDY4OS4zNywxNTAuOTEsNjg5LjM3LDE2My4xNCw2ODkuMzcsMTc1LjM2LDc1Mi40OSwxMjgsNzUyLjQ5LDEzOC41LDc1Mi40OSwxNDksNzUyLjQ5LDE1OS41LDc1Mi40OSwxNzBdLCJleHBhbmRlZE9wZW4iOlsyNDcuNTEsMTI4LDI0Ny41MSwxMzguNSwyNDcuNTEsMTQ5LDI0Ny41MSwxNTkuNSwyNDcuNTEsMTcwLDMxMC42MywxMjYuNDcsMzEwLjYzLDEzOC42OSwzMTAuNjMsMTUwLjkxLDMxMC42MywxNjMuMTQsMzEwLjYzLDE3NS4zNiwzNzMuNzYsMTI1LjE3LDM3My43NiwxMzguODUsMzczLjc2LDE1Mi41NCwzNzMuNzYsMTY2LjIyLDM3My43NiwxNzkuOSw0MzYuODgsMTI0LjMsNDM2Ljg4LDEzOC45Niw0MzYuODgsMTUzLjYyLDQzNi44OCwxNjguMjgsNDM2Ljg4LDE4Mi45Myw1MDAsMTI0LDUwMCwxMzksNTAwLDE1NCw1MDAsMTY5LDUwMCwxODQsNTYzLjEyLDEyNC4zLDU2My4xMiwxMzguOTYsNTYzLjEyLDE1My42Miw1NjMuMTIsMTY4LjI4LDU2My4xMiwxODIuOTMsNjI2LjI1LDEyNS4xNyw2MjYuMjUsMTM4Ljg1LDYyNi4yNSwxNTIuNTQsNjI2LjI1LDE2Ni4yMiw2MjYuMjUsMTc5LjksNjg5LjM3LDEyNi40Nyw2ODkuMzcsMTM4LjY5LDY4OS4zNywxNTAuOTEsNjg5LjM3LDE2My4xNCw2ODkuMzcsMTc1LjM2LDc1Mi40OSwxMjgsNzUyLjQ5LDEzOC41LDc1Mi40OSwxNDksNzUyLjQ5LDE1OS41LDc1Mi40OSwxNzBdLCJoeXBlckNsb3NlZCI6WzE0Ni41NCw4MywxNDYuNTQsOTEsMTQ2LjU0LDk5LDE0Ni41NCwxMDcsMTQ2LjU0LDExNSwyMzQuOSw4MS40NywyMzQuOSw5MS4xOSwyMzQuOSwxMDAuOTEsMjM0LjksMTEwLjY0LDIzNC45LDEyMC4zNiwzMjMuMjcsODAuMTcsMzIzLjI3LDkxLjM1LDMyMy4yNywxMDIuNTQsMzIzLjI3LDExMy43MiwzMjMuMjcsMTI0LjksNDExLjYzLDc5LjMsNDExLjYzLDkxLjQ2LDQxMS42MywxMDMuNjIsNDExLjYzLDExNS43OCw0MTEuNjMsMTI3LjkzLDUwMCw3OSw1MDAsOTEuNSw1MDAsMTA0LDUwMCwxMTYuNSw1MDAsMTI5LDU4OC4zNyw3OS4zLDU4OC4zNyw5MS40Niw1ODguMzcsMTAzLjYyLDU4OC4zNywxMTUuNzgsNTg4LjM3LDEyNy45Myw2NzYuNzMsODAuMTcsNjc2LjczLDkxLjM1LDY3Ni43MywxMDIuNTQsNjc2LjczLDExMy43Miw2NzYuNzMsMTI0LjksNzY1LjEsODEuNDcsNzY1LjEsOTEuMTksNzY1LjEsMTAwLjkxLDc2NS4xLDExMC42NCw3NjUuMSwxMjAuMzYsODUzLjQ2LDgzLDg1My40Niw5MSw4NTMuNDYsOTksODUzLjQ2LDEwNyw4NTMuNDYsMTE1XSwiaHlwZXJPcGVuIjpbMTQ2LjU0LDgzLDE0Ni41NCw5MSwxNDYuNTQsOTksMTQ2LjU0LDEwNywxNDYuNTQsMTE1LDIzNC45LDgxLjQ3LDIzNC45LDkxLjE5LDIzNC45LDEwMC45MSwyMzQuOSwxMTAuNjQsMjM0LjksMTIwLjM2LDMyMy4yNyw4MC4xNywzMjMuMjcsOTEuMzUsMzIzLjI3LDEwMi41NCwzMjMuMjcsMTEzLjcyLDMyMy4yNywxMjQuOSw0MTEuNjMsNzkuMyw0MTEuNjMsOTEuNDYsNDExLjYzLDEwMy42Miw0MTEuNjMsMTE1Ljc4LDQxMS42MywxMjcuOTMsNTAwLDc5LDUwMCw5MS41LDUwMCwxMDQsNTAwLDExNi41LDUwMCwxMjksNTg4LjM3LDc5LjMsNTg4LjM3LDkxLjQ2LDU4OC4zNywxMDMuNjIsNTg4LjM3LDExNS43OCw1ODguMzcsMTI3LjkzLDY3Ni43Myw4MC4xNyw2NzYuNzMsOTEuMzUsNjc2LjczLDEwMi41NCw2NzYuNzMsMTEzLjcyLDY3Ni43MywxMjQuOSw3NjUuMSw4MS40Nyw3NjUuMSw5MS4xOSw3NjUuMSwxMDAuOTEsNzY1LjEsMTEwLjY0LDc2NS4xLDEyMC4zNiw4NTMuNDYsODMsODUzLjQ2LDkxLDg1My40Niw5OSw4NTMuNDYsMTA3LDg1My40NiwxMTVdfX0seyJpZCI6ImNlcnZpeC1sZWZ0IiwibmFtZSI6IuW3puS+p+Wuq+miiOWPo+S4jumYtOmBk+Wjge+8iOekuuS+i++8iSIsInBhcnRJZCI6ImNlcnZpeC1sZWZ0Iiwicm9sZSI6IndhbGwiLCJsYXllck9yZGVyIjo0LCJmaWxsIjoiI2QzOGE5ZSIsIm9wYWNpdHkiOjAuOTIsInRleHR1cmVJZCI6bnVsbCwidGV4dHVyZU9wYWNpdHkiOjEsInJlcGVhdCI6ZmFsc2UsInRpbGVTY2FsZSI6MSwidXYiOlswLDAsMC4yNSwwLDAuNSwwLDAuNzUsMCwxLDAsMCwwLjEyNSwwLjI1LDAuMTI1LDAuNSwwLjEyNSwwLjc1LDAuMTI1LDEsMC4xMjUsMCwwLjI1LDAuMjUsMC4yNSwwLjUsMC4yNSwwLjc1LDAuMjUsMSwwLjI1LDAsMC4zNzUsMC4yNSwwLjM3NSwwLjUsMC4zNzUsMC43NSwwLjM3NSwxLDAuMzc1LDAsMC41LDAuMjUsMC41LDAuNSwwLjUsMC43NSwwLjUsMSwwLjUsMCwwLjYyNSwwLjI1LDAuNjI1LDAuNSwwLjYyNSwwLjc1LDAuNjI1LDEsMC42MjUsMCwwLjc1LDAuMjUsMC43NSwwLjUsMC43NSwwLjc1LDAuNzUsMSwwLjc1LDAsMC44NzUsMC4yNSwwLjg3NSwwLjUsMC44NzUsMC43NSwwLjg3NSwxLDAuODc1LDAsMSwwLjI1LDEsMC41LDEsMC43NSwxLDEsMV0sImluZGljZXMiOlswLDEsNiwwLDYsNSwxLDIsNywxLDcsNiwyLDMsOCwyLDgsNywzLDQsOSwzLDksOCw1LDYsMTEsNSwxMSwxMCw2LDcsMTIsNiwxMiwxMSw3LDgsMTMsNywxMywxMiw4LDksMTQsOCwxNCwxMywxMCwxMSwxNiwxMCwxNiwxNSwxMSwxMiwxNywxMSwxNywxNiwxMiwxMywxOCwxMiwxOCwxNywxMywxNCwxOSwxMywxOSwxOCwxNSwxNiwyMSwxNSwyMSwyMCwxNiwxNywyMiwxNiwyMiwyMSwxNywxOCwyMywxNywyMywyMiwxOCwxOSwyNCwxOCwyNCwyMywyMCwyMSwyNiwyMCwyNiwyNSwyMSwyMiwyNywyMSwyNywyNiwyMiwyMywyOCwyMiwyOCwyNywyMywyNCwyOSwyMywyOSwyOCwyNSwyNiwzMSwyNSwzMSwzMCwyNiwyNywzMiwyNiwzMiwzMSwyNywyOCwzMywyNywzMywzMiwyOCwyOSwzNCwyOCwzNCwzMywzMCwzMSwzNiwzMCwzNiwzNSwzMSwzMiwzNywzMSwzNywzNiwzMiwzMywzOCwzMiwzOCwzNywzMywzNCwzOSwzMywzOSwzOCwzNSwzNiw0MSwzNSw0MSw0MCwzNiwzNyw0MiwzNiw0Miw0MSwzNywzOCw0MywzNyw0Myw0MiwzOCwzOSw0NCwzOCw0NCw0M10sInZlcnRleENvdW50Ijo0NSwiY29ybmVycyI6eyJyZXN0Q2xvc2VkIjpbNDQyLDQ3NSw0NTIsNDc1LDQ2Miw0NzUsNDcyLDQ3NSw0ODIsNDc1LDQ0My4yNCw1MDYuODgsNDUzLjI0LDUwNi44OCw0NjMuMjQsNTA2Ljg4LDQ3My4yNCw1MDYuODgsNDgzLjI0LDUwNi44OCw0NDQuMzQsNTM4Ljc1LDQ1NC4zNCw1MzguNzUsNDY0LjM0LDUzOC43NSw0NzQuMzQsNTM4Ljc1LDQ4NC4zNCw1MzguNzUsNDQ1LjMsNTcwLjYzLDQ1NS4zLDU3MC42Myw0NjUuMyw1NzAuNjMsNDc1LjMsNTcwLjYzLDQ4NS4zLDU3MC42Myw0NDYuMTMsNjAyLjUsNDU2LjEzLDYwMi41LDQ2Ni4xMyw2MDIuNSw0NzYuMTMsNjAyLjUsNDg2LjEzLDYwMi41LDQ0Ni44LDYzNC4zOCw0NTYuOCw2MzQuMzgsNDY2LjgsNjM0LjM4LDQ3Ni44LDYzNC4zOCw0ODYuOCw2MzQuMzgsNDQ3LjM0LDY2Ni4yNSw0NTcuMzQsNjY2LjI1LDQ2Ny4zNCw2NjYuMjUsNDc3LjM0LDY2Ni4yNSw0ODcuMzQsNjY2LjI1LDQ0Ny43NCw2OTguMTMsNDU3Ljc0LDY5OC4xMyw0NjcuNzQsNjk4LjEzLDQ3Ny43NCw2OTguMTMsNDg3Ljc0LDY5OC4xMyw0NDgsNzMwLDQ1OCw3MzAsNDY4LDczMCw0NzgsNzMwLDQ4OCw3MzBdLCJyZXN0T3BlbiI6WzQxNiw0NzUsNDI0LDQ3NSw0MzIsNDc1LDQ0MCw0NzUsNDQ4LDQ3NSw0MTguNDIsNTA2Ljg4LDQyNi40Miw1MDYuODgsNDM0LjQyLDUwNi44OCw0NDIuNDIsNTA2Ljg4LDQ1MC40Miw1MDYuODgsNDIwLjQ0LDUzOC43NSw0MjguNDQsNTM4Ljc1LDQzNi40NCw1MzguNzUsNDQ0LjQ0LDUzOC43NSw0NTIuNDQsNTM4Ljc1LDQyMi4wNSw1NzAuNjMsNDMwLjA1LDU3MC42Myw0MzguMDUsNTcwLjYzLDQ0Ni4wNSw1NzAuNjMsNDU0LjA1LDU3MC42Myw0MjMuMjUsNjAyLjUsNDMxLjI1LDYwMi41LDQzOS4yNSw2MDIuNSw0NDcuMjUsNjAyLjUsNDU1LjI1LDYwMi41LDQyNC4wNSw2MzQuMzgsNDMyLjA1LDYzNC4zOCw0NDAuMDUsNjM0LjM4LDQ0OC4wNSw2MzQuMzgsNDU2LjA1LDYzNC4zOCw0MjQuNDQsNjY2LjI1LDQzMi40NCw2NjYuMjUsNDQwLjQ0LDY2Ni4yNSw0NDguNDQsNjY2LjI1LDQ1Ni40NCw2NjYuMjUsNDI0LjQyLDY5OC4xMyw0MzIuNDIsNjk4LjEzLDQ0MC40Miw2OTguMTMsNDQ4LjQyLDY5OC4xMyw0NTYuNDIsNjk4LjEzLDQyNCw3MzAsNDMyLDczMCw0NDAsNzMwLDQ0OCw3MzAsNDU2LDczMF0sImV4cGFuZGVkQ2xvc2VkIjpbNDM0LDQ5NSw0NDQsNDk1LDQ1NCw0OTUsNDY0LDQ5NSw0NzQsNDk1LDQzNS43MSw1MjYuODgsNDQ1LjcxLDUyNi44OCw0NTUuNzEsNTI2Ljg4LDQ2NS43MSw1MjYuODgsNDc1LjcxLDUyNi44OCw0MzcuMjIsNTU4Ljc1LDQ0Ny4yMiw1NTguNzUsNDU3LjIyLDU1OC43NSw0NjcuMjIsNTU4Ljc1LDQ3Ny4yMiw1NTguNzUsNDM4LjUyLDU5MC42Myw0NDguNTIsNTkwLjYzLDQ1OC41Miw1OTAuNjMsNDY4LjUyLDU5MC42Myw0NzguNTIsNTkwLjYzLDQzOS42Myw2MjIuNSw0NDkuNjMsNjIyLjUsNDU5LjYzLDYyMi41LDQ2OS42Myw2MjIuNSw0NzkuNjMsNjIyLjUsNDQwLjUyLDY1NC4zOCw0NTAuNTIsNjU0LjM4LDQ2MC41Miw2NTQuMzgsNDcwLjUyLDY1NC4zOCw0ODAuNTIsNjU0LjM4LDQ0MS4yMiw2ODYuMjUsNDUxLjIyLDY4Ni4yNSw0NjEuMjIsNjg2LjI1LDQ3MS4yMiw2ODYuMjUsNDgxLjIyLDY4Ni4yNSw0NDEuNzEsNzE4LjEzLDQ1MS43MSw3MTguMTMsNDYxLjcxLDcxOC4xMyw0NzEuNzEsNzE4LjEzLDQ4MS43MSw3MTguMTMsNDQyLDc1MCw0NTIsNzUwLDQ2Miw3NTAsNDcyLDc1MCw0ODIsNzUwXSwiZXhwYW5kZWRPcGVuIjpbNDA4LDQ5NSw0MTYsNDk1LDQyNCw0OTUsNDMyLDQ5NSw0NDAsNDk1LDQxMC44OSw1MjYuODgsNDE4Ljg5LDUyNi44OCw0MjYuODksNTI2Ljg4LDQzNC44OSw1MjYuODgsNDQyLjg5LDUyNi44OCw0MTMuMzEsNTU4Ljc1LDQyMS4zMSw1NTguNzUsNDI5LjMxLDU1OC43NSw0MzcuMzEsNTU4Ljc1LDQ0NS4zMSw1NTguNzUsNDE1LjI3LDU5MC42Myw0MjMuMjcsNTkwLjYzLDQzMS4yNyw1OTAuNjMsNDM5LjI3LDU5MC42Myw0NDcuMjcsNTkwLjYzLDQxNi43NSw2MjIuNSw0MjQuNzUsNjIyLjUsNDMyLjc1LDYyMi41LDQ0MC43NSw2MjIuNSw0NDguNzUsNjIyLjUsNDE3Ljc3LDY1NC4zOCw0MjUuNzcsNjU0LjM4LDQzMy43Nyw2NTQuMzgsNDQxLjc3LDY1NC4zOCw0NDkuNzcsNjU0LjM4LDQxOC4zMSw2ODYuMjUsNDI2LjMxLDY4Ni4yNSw0MzQuMzEsNjg2LjI1LDQ0Mi4zMSw2ODYuMjUsNDUwLjMxLDY4Ni4yNSw0MTguMzksNzE4LjEzLDQyNi4zOSw3MTguMTMsNDM0LjM5LDcxOC4xMyw0NDIuMzksNzE4LjEzLDQ1MC4zOSw3MTguMTMsNDE4LDc1MCw0MjYsNzUwLDQzNCw3NTAsNDQyLDc1MCw0NTAsNzUwXSwiaHlwZXJDbG9zZWQiOls0MjYsNDk1LDQzNiw0OTUsNDQ2LDQ5NSw0NTYsNDk1LDQ2Niw0OTUsNDI4LjkzLDUyNi44OCw0MzguOTMsNTI2Ljg4LDQ0OC45Myw1MjYuODgsNDU4LjkzLDUyNi44OCw0NjguOTMsNTI2Ljg4LDQzMS41OSw1NTguNzUsNDQxLjU5LDU1OC43NSw0NTEuNTksNTU4Ljc1LDQ2MS41OSw1NTguNzUsNDcxLjU5LDU1OC43NSw0MzMuOTksNTkwLjYzLDQ0My45OSw1OTAuNjMsNDUzLjk5LDU5MC42Myw0NjMuOTksNTkwLjYzLDQ3My45OSw1OTAuNjMsNDM2LjEzLDYyMi41LDQ0Ni4xMyw2MjIuNSw0NTYuMTMsNjIyLjUsNDY2LjEzLDYyMi41LDQ3Ni4xMyw2MjIuNSw0MzcuOTksNjU0LjM4LDQ0Ny45OSw2NTQuMzgsNDU3Ljk5LDY1NC4zOCw0NjcuOTksNjU0LjM4LDQ3Ny45OSw2NTQuMzgsNDM5LjU5LDY4Ni4yNSw0NDkuNTksNjg2LjI1LDQ1OS41OSw2ODYuMjUsNDY5LjU5LDY4Ni4yNSw0NzkuNTksNjg2LjI1LDQ0MC45Myw3MTguMTMsNDUwLjkzLDcxOC4xMyw0NjAuOTMsNzE4LjEzLDQ3MC45Myw3MTguMTMsNDgwLjkzLDcxOC4xMyw0NDIsNzUwLDQ1Miw3NTAsNDYyLDc1MCw0NzIsNzUwLDQ4Miw3NTBdLCJoeXBlck9wZW4iOls0MDAsNDk1LDQwOCw0OTUsNDE2LDQ5NSw0MjQsNDk1LDQzMiw0OTUsNDA0LjExLDUyNi44OCw0MTIuMTEsNTI2Ljg4LDQyMC4xMSw1MjYuODgsNDI4LjExLDUyNi44OCw0MzYuMTEsNTI2Ljg4LDQwNy42OSw1NTguNzUsNDE1LjY5LDU1OC43NSw0MjMuNjksNTU4Ljc1LDQzMS42OSw1NTguNzUsNDM5LjY5LDU1OC43NSw0MTAuNzMsNTkwLjYzLDQxOC43Myw1OTAuNjMsNDI2LjczLDU5MC42Myw0MzQuNzMsNTkwLjYzLDQ0Mi43Myw1OTAuNjMsNDEzLjI1LDYyMi41LDQyMS4yNSw2MjIuNSw0MjkuMjUsNjIyLjUsNDM3LjI1LDYyMi41LDQ0NS4yNSw2MjIuNSw0MTUuMjMsNjU0LjM4LDQyMy4yMyw2NTQuMzgsNDMxLjIzLDY1NC4zOCw0MzkuMjMsNjU0LjM4LDQ0Ny4yMyw2NTQuMzgsNDE2LjY5LDY4Ni4yNSw0MjQuNjksNjg2LjI1LDQzMi42OSw2ODYuMjUsNDQwLjY5LDY4Ni4yNSw0NDguNjksNjg2LjI1LDQxNy42MSw3MTguMTMsNDI1LjYxLDcxOC4xMyw0MzMuNjEsNzE4LjEzLDQ0MS42MSw3MTguMTMsNDQ5LjYxLDcxOC4xMyw0MTgsNzUwLDQyNiw3NTAsNDM0LDc1MCw0NDIsNzUwLDQ1MCw3NTBdfX0seyJpZCI6ImNlcnZpeC1yaWdodCIsIm5hbWUiOiLlj7Pkvqflrqvpoojlj6PkuI7pmLTpgZPlo4HvvIjnpLrkvovvvIkiLCJwYXJ0SWQiOiJjZXJ2aXgtcmlnaHQiLCJyb2xlIjoid2FsbCIsImxheWVyT3JkZXIiOjUsImZpbGwiOiIjZDM4YTllIiwib3BhY2l0eSI6MC45MiwidGV4dHVyZUlkIjpudWxsLCJ0ZXh0dXJlT3BhY2l0eSI6MSwicmVwZWF0IjpmYWxzZSwidGlsZVNjYWxlIjoxLCJ1diI6WzAsMCwwLjI1LDAsMC41LDAsMC43NSwwLDEsMCwwLDAuMTI1LDAuMjUsMC4xMjUsMC41LDAuMTI1LDAuNzUsMC4xMjUsMSwwLjEyNSwwLDAuMjUsMC4yNSwwLjI1LDAuNSwwLjI1LDAuNzUsMC4yNSwxLDAuMjUsMCwwLjM3NSwwLjI1LDAuMzc1LDAuNSwwLjM3NSwwLjc1LDAuMzc1LDEsMC4zNzUsMCwwLjUsMC4yNSwwLjUsMC41LDAuNSwwLjc1LDAuNSwxLDAuNSwwLDAuNjI1LDAuMjUsMC42MjUsMC41LDAuNjI1LDAuNzUsMC42MjUsMSwwLjYyNSwwLDAuNzUsMC4yNSwwLjc1LDAuNSwwLjc1LDAuNzUsMC43NSwxLDAuNzUsMCwwLjg3NSwwLjI1LDAuODc1LDAuNSwwLjg3NSwwLjc1LDAuODc1LDEsMC44NzUsMCwxLDAuMjUsMSwwLjUsMSwwLjc1LDEsMSwxXSwiaW5kaWNlcyI6WzAsMSw2LDAsNiw1LDEsMiw3LDEsNyw2LDIsMyw4LDIsOCw3LDMsNCw5LDMsOSw4LDUsNiwxMSw1LDExLDEwLDYsNywxMiw2LDEyLDExLDcsOCwxMyw3LDEzLDEyLDgsOSwxNCw4LDE0LDEzLDEwLDExLDE2LDEwLDE2LDE1LDExLDEyLDE3LDExLDE3LDE2LDEyLDEzLDE4LDEyLDE4LDE3LDEzLDE0LDE5LDEzLDE5LDE4LDE1LDE2LDIxLDE1LDIxLDIwLDE2LDE3LDIyLDE2LDIyLDIxLDE3LDE4LDIzLDE3LDIzLDIyLDE4LDE5LDI0LDE4LDI0LDIzLDIwLDIxLDI2LDIwLDI2LDI1LDIxLDIyLDI3LDIxLDI3LDI2LDIyLDIzLDI4LDIyLDI4LDI3LDIzLDI0LDI5LDIzLDI5LDI4LDI1LDI2LDMxLDI1LDMxLDMwLDI2LDI3LDMyLDI2LDMyLDMxLDI3LDI4LDMzLDI3LDMzLDMyLDI4LDI5LDM0LDI4LDM0LDMzLDMwLDMxLDM2LDMwLDM2LDM1LDMxLDMyLDM3LDMxLDM3LDM2LDMyLDMzLDM4LDMyLDM4LDM3LDMzLDM0LDM5LDMzLDM5LDM4LDM1LDM2LDQxLDM1LDQxLDQwLDM2LDM3LDQyLDM2LDQyLDQxLDM3LDM4LDQzLDM3LDQzLDQyLDM4LDM5LDQ0LDM4LDQ0LDQzXSwidmVydGV4Q291bnQiOjQ1LCJjb3JuZXJzIjp7InJlc3RDbG9zZWQiOls1MTgsNDc1LDUyOCw0NzUsNTM4LDQ3NSw1NDgsNDc1LDU1OCw0NzUsNTE2Ljc2LDUwNi44OCw1MjYuNzYsNTA2Ljg4LDUzNi43Niw1MDYuODgsNTQ2Ljc2LDUwNi44OCw1NTYuNzYsNTA2Ljg4LDUxNS42Niw1MzguNzUsNTI1LjY2LDUzOC43NSw1MzUuNjYsNTM4Ljc1LDU0NS42Niw1MzguNzUsNTU1LjY2LDUzOC43NSw1MTQuNyw1NzAuNjMsNTI0LjcsNTcwLjYzLDUzNC43LDU3MC42Myw1NDQuNyw1NzAuNjMsNTU0LjcsNTcwLjYzLDUxMy44OCw2MDIuNSw1MjMuODgsNjAyLjUsNTMzLjg4LDYwMi41LDU0My44OCw2MDIuNSw1NTMuODgsNjAyLjUsNTEzLjIsNjM0LjM4LDUyMy4yLDYzNC4zOCw1MzMuMiw2MzQuMzgsNTQzLjIsNjM0LjM4LDU1My4yLDYzNC4zOCw1MTIuNjYsNjY2LjI1LDUyMi42Niw2NjYuMjUsNTMyLjY2LDY2Ni4yNSw1NDIuNjYsNjY2LjI1LDU1Mi42Niw2NjYuMjUsNTEyLjI2LDY5OC4xMyw1MjIuMjYsNjk4LjEzLDUzMi4yNiw2OTguMTMsNTQyLjI2LDY5OC4xMyw1NTIuMjYsNjk4LjEzLDUxMiw3MzAsNTIyLDczMCw1MzIsNzMwLDU0Miw3MzAsNTUyLDczMF0sInJlc3RPcGVuIjpbNTUyLDQ3NSw1NjAsNDc1LDU2OCw0NzUsNTc2LDQ3NSw1ODQsNDc1LDU0OS41OCw1MDYuODgsNTU3LjU4LDUwNi44OCw1NjUuNTgsNTA2Ljg4LDU3My41OCw1MDYuODgsNTgxLjU4LDUwNi44OCw1NDcuNTYsNTM4Ljc1LDU1NS41Niw1MzguNzUsNTYzLjU2LDUzOC43NSw1NzEuNTYsNTM4Ljc1LDU3OS41Niw1MzguNzUsNTQ1Ljk1LDU3MC42Myw1NTMuOTUsNTcwLjYzLDU2MS45NSw1NzAuNjMsNTY5Ljk1LDU3MC42Myw1NzcuOTUsNTcwLjYzLDU0NC43NSw2MDIuNSw1NTIuNzUsNjAyLjUsNTYwLjc1LDYwMi41LDU2OC43NSw2MDIuNSw1NzYuNzUsNjAyLjUsNTQzLjk1LDYzNC4zOCw1NTEuOTUsNjM0LjM4LDU1OS45NSw2MzQuMzgsNTY3Ljk1LDYzNC4zOCw1NzUuOTUsNjM0LjM4LDU0My41Niw2NjYuMjUsNTUxLjU2LDY2Ni4yNSw1NTkuNTYsNjY2LjI1LDU2Ny41Niw2NjYuMjUsNTc1LjU2LDY2Ni4yNSw1NDMuNTgsNjk4LjEzLDU1MS41OCw2OTguMTMsNTU5LjU4LDY5OC4xMyw1NjcuNTgsNjk4LjEzLDU3NS41OCw2OTguMTMsNTQ0LDczMCw1NTIsNzMwLDU2MCw3MzAsNTY4LDczMCw1NzYsNzMwXSwiZXhwYW5kZWRDbG9zZWQiOls1MjYsNDk1LDUzNiw0OTUsNTQ2LDQ5NSw1NTYsNDk1LDU2Niw0OTUsNTI0LjI5LDUyNi44OCw1MzQuMjksNTI2Ljg4LDU0NC4yOSw1MjYuODgsNTU0LjI5LDUyNi44OCw1NjQuMjksNTI2Ljg4LDUyMi43OCw1NTguNzUsNTMyLjc4LDU1OC43NSw1NDIuNzgsNTU4Ljc1LDU1Mi43OCw1NTguNzUsNTYyLjc4LDU1OC43NSw1MjEuNDgsNTkwLjYzLDUzMS40OCw1OTAuNjMsNTQxLjQ4LDU5MC42Myw1NTEuNDgsNTkwLjYzLDU2MS40OCw1OTAuNjMsNTIwLjM4LDYyMi41LDUzMC4zOCw2MjIuNSw1NDAuMzgsNjIyLjUsNTUwLjM4LDYyMi41LDU2MC4zOCw2MjIuNSw1MTkuNDgsNjU0LjM4LDUyOS40OCw2NTQuMzgsNTM5LjQ4LDY1NC4zOCw1NDkuNDgsNjU0LjM4LDU1OS40OCw2NTQuMzgsNTE4Ljc4LDY4Ni4yNSw1MjguNzgsNjg2LjI1LDUzOC43OCw2ODYuMjUsNTQ4Ljc4LDY4Ni4yNSw1NTguNzgsNjg2LjI1LDUxOC4yOSw3MTguMTMsNTI4LjI5LDcxOC4xMyw1MzguMjksNzE4LjEzLDU0OC4yOSw3MTguMTMsNTU4LjI5LDcxOC4xMyw1MTgsNzUwLDUyOCw3NTAsNTM4LDc1MCw1NDgsNzUwLDU1OCw3NTBdLCJleHBhbmRlZE9wZW4iOls1NjAsNDk1LDU2OCw0OTUsNTc2LDQ5NSw1ODQsNDk1LDU5Miw0OTUsNTU3LjExLDUyNi44OCw1NjUuMTEsNTI2Ljg4LDU3My4xMSw1MjYuODgsNTgxLjExLDUyNi44OCw1ODkuMTEsNTI2Ljg4LDU1NC42OSw1NTguNzUsNTYyLjY5LDU1OC43NSw1NzAuNjksNTU4Ljc1LDU3OC42OSw1NTguNzUsNTg2LjY5LDU1OC43NSw1NTIuNzMsNTkwLjYzLDU2MC43Myw1OTAuNjMsNTY4LjczLDU5MC42Myw1NzYuNzMsNTkwLjYzLDU4NC43Myw1OTAuNjMsNTUxLjI1LDYyMi41LDU1OS4yNSw2MjIuNSw1NjcuMjUsNjIyLjUsNTc1LjI1LDYyMi41LDU4My4yNSw2MjIuNSw1NTAuMjMsNjU0LjM4LDU1OC4yMyw2NTQuMzgsNTY2LjIzLDY1NC4zOCw1NzQuMjMsNjU0LjM4LDU4Mi4yMyw2NTQuMzgsNTQ5LjY5LDY4Ni4yNSw1NTcuNjksNjg2LjI1LDU2NS42OSw2ODYuMjUsNTczLjY5LDY4Ni4yNSw1ODEuNjksNjg2LjI1LDU0OS42MSw3MTguMTMsNTU3LjYxLDcxOC4xMyw1NjUuNjEsNzE4LjEzLDU3My42MSw3MTguMTMsNTgxLjYxLDcxOC4xMyw1NTAsNzUwLDU1OCw3NTAsNTY2LDc1MCw1NzQsNzUwLDU4Miw3NTBdLCJoeXBlckNsb3NlZCI6WzUzNCw0OTUsNTQ0LDQ5NSw1NTQsNDk1LDU2NCw0OTUsNTc0LDQ5NSw1MzEuMDcsNTI2Ljg4LDU0MS4wNyw1MjYuODgsNTUxLjA3LDUyNi44OCw1NjEuMDcsNTI2Ljg4LDU3MS4wNyw1MjYuODgsNTI4LjQxLDU1OC43NSw1MzguNDEsNTU4Ljc1LDU0OC40MSw1NTguNzUsNTU4LjQxLDU1OC43NSw1NjguNDEsNTU4Ljc1LDUyNi4wMSw1OTAuNjMsNTM2LjAxLDU5MC42Myw1NDYuMDEsNTkwLjYzLDU1Ni4wMSw1OTAuNjMsNTY2LjAxLDU5MC42Myw1MjMuODgsNjIyLjUsNTMzLjg4LDYyMi41LDU0My44OCw2MjIuNSw1NTMuODgsNjIyLjUsNTYzLjg4LDYyMi41LDUyMi4wMSw2NTQuMzgsNTMyLjAxLDY1NC4zOCw1NDIuMDEsNjU0LjM4LDU1Mi4wMSw2NTQuMzgsNTYyLjAxLDY1NC4zOCw1MjAuNDEsNjg2LjI1LDUzMC40MSw2ODYuMjUsNTQwLjQxLDY4Ni4yNSw1NTAuNDEsNjg2LjI1LDU2MC40MSw2ODYuMjUsNTE5LjA3LDcxOC4xMyw1MjkuMDcsNzE4LjEzLDUzOS4wNyw3MTguMTMsNTQ5LjA3LDcxOC4xMyw1NTkuMDcsNzE4LjEzLDUxOCw3NTAsNTI4LDc1MCw1MzgsNzUwLDU0OCw3NTAsNTU4LDc1MF0sImh5cGVyT3BlbiI6WzU2OCw0OTUsNTc2LDQ5NSw1ODQsNDk1LDU5Miw0OTUsNjAwLDQ5NSw1NjMuODksNTI2Ljg4LDU3MS44OSw1MjYuODgsNTc5Ljg5LDUyNi44OCw1ODcuODksNTI2Ljg4LDU5NS44OSw1MjYuODgsNTYwLjMxLDU1OC43NSw1NjguMzEsNTU4Ljc1LDU3Ni4zMSw1NTguNzUsNTg0LjMxLDU1OC43NSw1OTIuMzEsNTU4Ljc1LDU1Ny4yNyw1OTAuNjMsNTY1LjI3LDU5MC42Myw1NzMuMjcsNTkwLjYzLDU4MS4yNyw1OTAuNjMsNTg5LjI3LDU5MC42Myw1NTQuNzUsNjIyLjUsNTYyLjc1LDYyMi41LDU3MC43NSw2MjIuNSw1NzguNzUsNjIyLjUsNTg2Ljc1LDYyMi41LDU1Mi43Nyw2NTQuMzgsNTYwLjc3LDY1NC4zOCw1NjguNzcsNjU0LjM4LDU3Ni43Nyw2NTQuMzgsNTg0Ljc3LDY1NC4zOCw1NTEuMzEsNjg2LjI1LDU1OS4zMSw2ODYuMjUsNTY3LjMxLDY4Ni4yNSw1NzUuMzEsNjg2LjI1LDU4My4zMSw2ODYuMjUsNTUwLjM5LDcxOC4xMyw1NTguMzksNzE4LjEzLDU2Ni4zOSw3MTguMTMsNTc0LjM5LDcxOC4xMyw1ODIuMzksNzE4LjEzLDU1MCw3NTAsNTU4LDc1MCw1NjYsNzUwLDU3NCw3NTAsNTgyLDc1MF19fV0sImNhdml0aWVzIjpbeyJpZCI6ImNhdml0eS11cHBlciIsIm5hbWUiOiLlrqvohZQiLCJmaWxsIjoiIzQzMWUyYyIsImNvcm5lcnMiOnsicmVzdENsb3NlZCI6WzM5NSwyMzUsNDAwLjIzLDI2NSw0MDUuNDUsMjk1LDQxMC42OCwzMjUsNDE1LjkxLDM1NSw0MjgsMzg1LDQ0NC42Nyw0MTUsNDYxLjMzLDQ0NSw0NzgsNDc1LDUyMiw0NzUsNTM4LjY3LDQ0NSw1NTUuMzMsNDE1LDU3MiwzODUsNTg0LjA5LDM1NSw1ODkuMzIsMzI1LDU5NC41NSwyOTUsNTk5Ljc3LDI2NSw2MDUsMjM1XSwicmVzdE9wZW4iOlszOTUsMjM1LDQwMC4yMywyNjUsNDA1LjQ1LDI5NSw0MTAuNjgsMzI1LDQxNS45MSwzNTUsNDI4LDM4NSw0NDQuNjcsNDE1LDQ2MS4zMyw0NDUsNDc4LDQ3NSw1MjIsNDc1LDUzOC42Nyw0NDUsNTU1LjMzLDQxNSw1NzIsMzg1LDU4NC4wOSwzNTUsNTg5LjMyLDMyNSw1OTQuNTUsMjk1LDU5OS43NywyNjUsNjA1LDIzNV0sImV4cGFuZGVkQ2xvc2VkIjpbMjgwLDE3MCwyODEuODIsMjA3LjU1LDI4My42NCwyNDYuMDgsMjg1LjQ1LDI4NS42MiwyODcuMjcsMzI2LjE0LDMxNi42NywzNjcuNTEsMzY0LjQ0LDQwOS41OSw0MTIuMjIsNDUyLjE3LDQ2MCw0OTUsNTQwLDQ5NSw1ODcuNzgsNDUyLjE3LDYzNS41Niw0MDkuNTksNjgzLjMzLDM2Ny41MSw3MTIuNzMsMzI2LjE0LDcxNC41NSwyODUuNjIsNzE2LjM2LDI0Ni4wOCw3MTguMTgsMjA3LjU1LDcyMCwxNzBdLCJleHBhbmRlZE9wZW4iOlsyODAsMTcwLDI4MS44MiwyMDcuNTUsMjgzLjY0LDI0Ni4wOCwyODUuNDUsMjg1LjYyLDI4Ny4yNywzMjYuMTQsMzE2LjY3LDM2Ny41MSwzNjQuNDQsNDA5LjU5LDQxMi4yMiw0NTIuMTcsNDYwLDQ5NSw1NDAsNDk1LDU4Ny43OCw0NTIuMTcsNjM1LjU2LDQwOS41OSw2ODMuMzMsMzY3LjUxLDcxMi43MywzMjYuMTQsNzE0LjU1LDI4NS42Miw3MTYuMzYsMjQ2LjA4LDcxOC4xOCwyMDcuNTUsNzIwLDE3MF0sImh5cGVyQ2xvc2VkIjpbMTcwLDExNSwxNjYuMTQsMTU3Ljg5LDE2Mi4yNywyMDIuMjUsMTU4LjQxLDI0OC4xMiwxNTQuNTUsMjk1LjQ1LDIwMS4xNywzNDQuMDgsMjgxLjQ0LDM5My43NiwzNjEuNzIsNDQ0LjE5LDQ0Miw0OTUsNTU4LDQ5NSw2MzguMjgsNDQ0LjE5LDcxOC41NiwzOTMuNzYsNzk4LjgzLDM0NC4wOCw4NDUuNDUsMjk1LjQ1LDg0MS41OSwyNDguMTIsODM3LjczLDIwMi4yNSw4MzMuODYsMTU3Ljg5LDgzMCwxMTVdLCJoeXBlck9wZW4iOlsxNzAsMTE1LDE2Ni4xNCwxNTcuODksMTYyLjI3LDIwMi4yNSwxNTguNDEsMjQ4LjEyLDE1NC41NSwyOTUuNDUsMjAxLjE3LDM0NC4wOCwyODEuNDQsMzkzLjc2LDM2MS43Miw0NDQuMTksNDQyLDQ5NSw1NTgsNDk1LDYzOC4yOCw0NDQuMTksNzE4LjU2LDM5My43Niw3OTguODMsMzQ0LjA4LDg0NS40NSwyOTUuNDUsODQxLjU5LDI0OC4xMiw4MzcuNzMsMjAyLjI1LDgzMy44NiwxNTcuODksODMwLDExNV19fSx7ImlkIjoiY2F2aXR5LWxvd2VyIiwibmFtZSI6IumYtOmBk+iFlCIsImZpbGwiOiIjMzUxNzI0IiwiY29ybmVycyI6eyJyZXN0Q2xvc2VkIjpbNDgyLDQ3NSw0ODMuOTIsNTI2LDQ4NS40OCw1NzcsNDg2LjY4LDYyOCw0ODcuNTIsNjc5LDQ4OCw3MzAsNTEyLDczMCw1MTIuNDgsNjc5LDUxMy4zMiw2MjgsNTE0LjUyLDU3Nyw1MTYuMDgsNTI2LDUxOCw0NzVdLCJyZXN0T3BlbiI6WzQ0OCw0NzUsNDUxLjY4LDUyNiw0NTQuMzIsNTc3LDQ1NS45Miw2MjgsNDU2LjQ4LDY3OSw0NTYsNzMwLDU0NCw3MzAsNTQzLjUyLDY3OSw1NDQuMDgsNjI4LDU0NS42OCw1NzcsNTQ4LjMyLDUyNiw1NTIsNDc1XSwiZXhwYW5kZWRDbG9zZWQiOls0NzQsNDk1LDQ3Ni42NCw1NDYsNDc4Ljc2LDU5Nyw0ODAuMzYsNjQ4LDQ4MS40NCw2OTksNDgyLDc1MCw1MTgsNzUwLDUxOC41Niw2OTksNTE5LjY0LDY0OCw1MjEuMjQsNTk3LDUyMy4zNiw1NDYsNTI2LDQ5NV0sImV4cGFuZGVkT3BlbiI6WzQ0MCw0OTUsNDQ0LjQsNTQ2LDQ0Ny42LDU5Nyw0NDkuNiw2NDgsNDUwLjQsNjk5LDQ1MCw3NTAsNTUwLDc1MCw1NDkuNiw2OTksNTUwLjQsNjQ4LDU1Mi40LDU5Nyw1NTUuNiw1NDYsNTYwLDQ5NV0sImh5cGVyQ2xvc2VkIjpbNDY2LDQ5NSw0NzAuNTYsNTQ2LDQ3NC40NCw1OTcsNDc3LjY0LDY0OCw0ODAuMTYsNjk5LDQ4Miw3NTAsNTE4LDc1MCw1MTkuODQsNjk5LDUyMi4zNiw2NDgsNTI1LjU2LDU5Nyw1MjkuNDQsNTQ2LDUzNCw0OTVdLCJoeXBlck9wZW4iOls0MzIsNDk1LDQzOC4zMiw1NDYsNDQzLjI4LDU5Nyw0NDYuODgsNjQ4LDQ0OS4xMiw2OTksNDUwLDc1MCw1NTAsNzUwLDU1MC44OCw2OTksNTUzLjEyLDY0OCw1NTYuNzIsNTk3LDU2MS42OCw1NDYsNTY4LDQ5NV19fV19LCJ0ZXh0dXJlcyI6W10sInBoeXNpY3NNZXRhIjp7ImNvbmZpZyI6e319LCJidWRnZXQiOnsiYmF0Y2hDb3VudCI6NiwiY2F2aXR5Q291bnQiOjIsInZlcnRleENvdW50IjoyNzAsInRyaWFuZ2xlQ291bnQiOjM4NCwidGV4dHVyZUNvdW50IjowLCJ0ZXh0dXJlQnl0ZXMiOjAsImpzb25CeXRlcyI6MzA0NDQsInJlY29tbWVuZGVkTWF4Qnl0ZXMiOjQxOTQzMDQsIndpdGhpblJlY29tbWVuZGVkQnVkZ2V0Ijp0cnVlfSwiY2hlY2tzdW0iOiJmbnYxYTMyOmU0YzE2ZmU3In0K';
const CUSTOM_PACK_KEY = 'hq_astra_custom_pack_v1';
const MAX_CACHE_BYTES = 3.5 * 1024 * 1024;

function decodeBase64Json(b64) {
  if (!b64 || b64.startsWith('__ASTRA_')) return null;
  try {
    let jsonText = '';
    if (typeof atob === 'function' && typeof TextDecoder === 'function') {
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      jsonText = new TextDecoder('utf-8').decode(bytes);
    } else if (typeof Buffer === 'function') {
      jsonText = Buffer.from(b64, 'base64').toString('utf8');
    }
    const parsed = JSON.parse(jsonText);
    return validateRuntimePack(parsed).valid ? parsed : null;
  } catch {
    return null;
  }
}

class PerspectiveHost {
  constructor(options = {}) {
    this.options = options;
    this.stageEl = null;
    this.runtime = null;
    this.pack = null;
    this.packSource = 'default';
    this.customFileName = '';
    this.degradedReason = null;
    this.lastError = '';
    this.initResolved = false;
  }

  _storage() {
    if (this.options.storage) return this.options.storage;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
  }

  _loadBundledOrDefault() {
    if (this.options.bundledPack && validateRuntimePack(this.options.bundledPack).valid) {
      return { pack: this.options.bundledPack, source: 'bundled' };
    }
    const bundled = decodeBase64Json(BUNDLED_PACK_B64);
    if (bundled) return { pack: bundled, source: 'bundled' };
    return { pack: createDefaultFrontPack(), source: 'default' };
  }

  _resolveInitialPack() {
    if (this.pack) return this.pack;
    const storage = this._storage();
    if (storage) {
      try {
        const raw = storage.getItem(CUSTOM_PACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          const payload = parsed?.pack || parsed;
          if (validateRuntimePack(payload).valid) {
            this.pack = payload;
            this.packSource = 'custom';
            this.customFileName = parsed?.fileName || '';
            this.initResolved = true;
            return this.pack;
          }
        }
      } catch {}
    }
    const resolved = this._loadBundledOrDefault();
    this.pack = resolved.pack;
    this.packSource = resolved.source;
    this.initResolved = true;
    return this.pack;
  }

  _ensureRuntime(doc, snapshotV1, viewState) {
    if (this.runtime && this.stageEl) return true;
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || typeof targetDoc.createElement !== 'function') return false;
    const pack = this._resolveInitialPack();
    const mountRoot = targetDoc.createElement('div');
    mountRoot.className = 'hq-perspective-mount';
    mountRoot.style.cssText = 'width:100%;height:100%;min-height:220px';
    try {
      this.runtime = AstraPerspectiveRuntime.mount(mountRoot, pack, {
        snapshot: snapshotV1 || null,
        view: viewState || null,
        maxDpr: 2,
        minHeight: 220,
        onDegrade: (reason) => {
          this.degradedReason = reason || 'degraded';
        },
      });
      this.stageEl = mountRoot;
      const diag = this.runtime.getDiagnostics();
      if (diag.backend === 'degraded') {
        this.degradedReason = diag.degradedReason || 'no-canvas-context';
        return false;
      }
      return true;
    } catch (error) {
      this.degradedReason = error?.message || 'runtime-mount-failed';
      this.runtime = null;
      this.stageEl = null;
      return false;
    }
  }

  park() {
    if (this.stageEl && this.stageEl.parentElement) {
      this.stageEl.remove();
    }
  }

  attach(slotEl, snapshotV1, viewState) {
    if (!slotEl) return this.getStatus();
    const doc = slotEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const ok = this._ensureRuntime(doc, snapshotV1, viewState);
    if (ok && this.runtime && this.stageEl) {
      const diag = this.runtime.getDiagnostics();
      if (diag.backend !== 'degraded') {
        if (this.stageEl.parentElement !== slotEl) {
          slotEl.replaceChildren(this.stageEl);
        }
        this.runtime.setSnapshot(snapshotV1 || null);
        this.runtime.setView(viewState || null);
        this.runtime.resume();
        this.runtime.resize();
        return this.getStatus();
      }
    }
    return this.getStatus();
  }

  updatePose(snapshotV1, viewState) {
    if (!this.runtime) return false;
    const diag = this.runtime.getDiagnostics();
    if (diag.backend === 'degraded') return false;
    this.runtime.setSnapshot(snapshotV1 || null);
    this.runtime.setView(viewState || null);
    return true;
  }

  loadCustomPack(packObj, fileName = '') {
    const check = validateRuntimePack(packObj);
    if (!check.valid) {
      const msg = check.issues[0]?.message || '非法 Astra 运行时资产包。';
      this.lastError = msg;
      return { ok: false, error: msg, issues: check.issues };
    }
    try {
      if (this.runtime) {
        this.runtime.setAssetPack(packObj);
      }
      this.pack = packObj;
      this.packSource = 'custom';
      this.customFileName = fileName || packObj.meta?.projectName || '';
      this.lastError = '';
      const storage = this._storage();
      if (storage) {
        try {
          const payload = JSON.stringify({ fileName: this.customFileName, pack: packObj });
          if (payload.length <= MAX_CACHE_BYTES) storage.setItem(CUSTOM_PACK_KEY, payload);
        } catch {}
      }
      return { ok: true, status: this.getStatus() };
    } catch (error) {
      this.lastError = error?.message || '资产包载入失败';
      return { ok: false, error: this.lastError };
    }
  }

  clearCustomPack() {
    const storage = this._storage();
    if (storage) {
      try { storage.removeItem(CUSTOM_PACK_KEY); } catch {}
    }
    const resolved = this._loadBundledOrDefault();
    this.pack = resolved.pack;
    this.packSource = resolved.source;
    this.customFileName = '';
    this.lastError = '';
    if (this.runtime) {
      try { this.runtime.setAssetPack(this.pack); } catch {}
    }
    return { ok: true, status: this.getStatus() };
  }

  resetView() {
    this.runtime?.resetView();
  }

  pause() {
    this.runtime?.pause();
  }

  resume() {
    this.runtime?.resume();
  }

  dispose() {
    try { this.runtime?.dispose(); } catch {}
    this.runtime = null;
    try { this.stageEl?.remove?.(); } catch {}
    this.stageEl = null;
  }

  getStatus() {
    const diag = this.runtime ? this.runtime.getDiagnostics() : null;
    const pack = this.pack || this._resolveInitialPack();
    const isDegraded = !diag || diag.backend === 'degraded';
    return {
      mounted: Boolean(this.runtime && !isDegraded),
      backend: diag?.backend || 'svg-fallback',
      degradedReason: diag?.degradedReason || this.degradedReason || null,
      packSource: this.packSource,
      customFileName: this.customFileName,
      lastError: this.lastError,
      projectName: pack?.meta?.projectName || pack?.anatomyVariant || '正面子宫',
      isDefaultDemo: Boolean(pack?.meta?.isDefaultDemo),
      hasHyper: Boolean(pack?.rig?.hasHyper),
      vertexCount: diag?.vertexCount ?? pack?.budget?.vertexCount ?? 0,
      triangleCount: diag?.triangleCount ?? pack?.budget?.triangleCount ?? 0,
      batchCount: diag?.batchCount ?? pack?.rig?.batches?.length ?? 0,
    };
  }
}

return { PerspectiveHost };
})();

// ---- lib/ui.js ----
const { UI, profileText } = (() => {














function specialRows(special) {
  const s = obj(special);
  const labels = {
    类型: '类型', 避孕套数量: '避孕套数量', 上限: '上限', 精液来源: '精液来源',
    当前节数: '当前节数', 总节数: '总节数', 当前尺寸: '当前尺寸', 任务进度: '任务进度',
    当前档位: '当前档位', 最高档位: '最高档位', 剩余电量: '剩余电量', 编号: '编号', 钥匙持有者: '钥匙持有者',
  };
  return Object.entries(s).filter(([k, v]) => k !== '类型' && v != null && v !== '').map(([k, v]) => {
    const text = Array.isArray(v) ? v.join('、') : (typeof v === 'object' ? JSON.stringify(v) : v);
    return `<div class="hq-special-row"><span>${esc(labels[k] || k)}</span><b>${esc(text)}</b></div>`;
  }).join('');
}

function themeCard(state, id) {
  const meta = themeMeta(state, id);
  const progress = state.系统?.主题进度?.[id] || {};
  const active = meta.状态 === '激活';
  const primary = state.系统?.主推主题 === id;
  const pct = num(progress.主进度 ?? meta.主进度 ?? 0);
  const qual = progress.阶段定性 || meta.阶段定性 || meta.阶段 || '初始潜伏 · 等待剧情进一步推进';
  return `<article class="hq-theme-card ${active ? 'is-active' : ''} ${primary ? 'is-primary' : ''}" style="--theme-accent:${THEME_ACCENT[id] || '#d9b86a'}">
    <div class="hq-theme-top"><span class="hq-theme-icon">${icon(meta.图标 || id)}</span><div><b>${esc(themeDisplayName(meta, id))}</b><small>${esc(THEME_GROUP[id] || '主题')}${meta.阶段 ? ` · ${esc(meta.阶段)}` : ''}</small></div><span class="hq-theme-state">${esc(meta.状态 || '暂停')}</span></div>
    <p>${esc(meta.简介 || '')}</p>
    <div class="hq-theme-progress">${bar(meta.主进度标签 || '主题推进', pct, 100, 'gold')}<div class="hq-theme-qual"><span>阶段定性</span><b>${esc(qual)}</b></div></div>
    <div class="hq-theme-actions"><button class="hq-btn hq-btn-xs" data-action="toggle-theme" data-theme="${esc(id)}">${active ? '暂停' : '激活'}</button><button class="hq-btn hq-btn-xs" data-action="primary-theme" data-theme="${esc(id)}" ${primary ? 'disabled' : ''}>${primary ? '主推中' : '设为主推'}</button></div>
  </article>`;
}

function renderBeastWifeCard(state) {
  const bw = deriveBeastWifeStatus(state);
  const bwActive = bw.branches.some((b) => b.active);
  const combinedProgress = bw.branches.reduce((mx, b) => Math.max(mx, b.val), 0);
  const primaryId = state.系统?.主推主题;
  const isPrimary = primaryId === 'beast_wife' || bw.branches.some((b) => b.id === primaryId);
  const branchCard = (b) => {
    const qual = b.meta.阶段定性 || b.meta.阶段 || '等待推进';
    return `<div class="hq-beast-branch ${b.active ? 'is-active' : ''}">
      <div class="hq-beast-branch-head"><span class="hq-theme-icon">${icon(b.icon, 16)}</span><b>${esc(b.name)}</b><span class="hq-pill ${b.active ? 'ok' : 'muted'}">${b.active ? '激活' : '暂停'}</span></div>
      ${bar(b.meta.主进度标签 || '支线倾向', b.val, 100, 'rose')}
      <p class="hq-note">${esc(qual)}</p>
      <div class="hq-theme-actions"><button class="hq-btn hq-btn-xs" data-action="toggle-theme" data-theme="${esc(b.id)}">${b.active ? '暂停' : '激活'}</button><button class="hq-btn hq-btn-xs" data-action="primary-theme" data-theme="${esc(b.id)}" ${primaryId === b.id ? 'disabled' : ''}>${primaryId === b.id ? '主推分支' : '偏重此支线'}</button></div>
    </div>`;
  };
  return `<article class="hq-theme-card hq-beast-box ${bwActive ? 'is-active' : ''} ${isPrimary ? 'is-primary' : ''} ${bw.conflict ? 'is-conflict' : ''}" style="--theme-accent:${THEME_ACCENT.beast_wife || '#d47488'}">
    <div class="hq-theme-top"><span class="hq-theme-icon">${renderDualIcon(bw.dominantIcon, bw.secondaryIcon, 24)}</span><div><b>兽妻线（共主并行框）</b><small>动态兽支线（${bw.branches.length} 脉）· 主导 ${esc(bw.branches.find((b) => b.id === bw.dominantId)?.name || '犬妻')}${bw.conflict ? ' · 共妻冲突态' : ''}</small></div><span class="hq-theme-state">${bwActive ? '激活' : '暂停'}</span></div>
    <p>${esc(bw.summaryText)}</p>
    <div class="hq-theme-progress">${bar('兽妻线主导推进', combinedProgress, 100, 'gold')}<div class="hq-theme-qual"><span>兽妻定性</span><b>${esc(bw.badgeText)}</b></div></div>
    <div class="hq-beast-branches">
      ${bw.branches.map(branchCard).join('')}
    </div>
    <div class="hq-theme-actions"><button class="hq-btn hq-btn-xs" data-action="toggle-beast-wife">${bwActive ? '全暂停' : '兽妻双脉激活'}</button><button class="hq-btn hq-btn-xs" data-action="primary-theme" data-theme="${esc(bw.dominantId)}" ${isPrimary ? 'disabled' : ''}>${isPrimary ? '已主推兽妻线' : '设兽妻为主推'}</button></div>
  </article>`;
}

const SHOP_BROAD = ['上装', '下装', '内衣', '情趣制服', '道具', '饰品', '消耗品', '服务'];
const SHOP_BODY = ['头发', '头部', '面部', '口腔', '口穴', '咽喉', '颈部', '胸部', '乳头', '腰部', '臀部', '下体', '小穴', '后穴', '菊穴', '阴蒂', '尿道', '子宫', '腿部', '足部', '手部', '手腕', '全身'];
const SHOP_GENRES = ['日常百货/数码', '现代黑科技/整蛊', '催眠与感官工坊', '修仙合欢宗丹器', '西幻魔导奇物'];
const CATEGORY_ALIASES = { 上衣: '上装' };
const BODY_TAG_SET = new Set(SHOP_BODY);

function normalizeCategory(value) {
  const text = String(value || '未分类');
  return CATEGORY_ALIASES[text] || text;
}

function genresOf(item) {
  const tags = listOf(item?.题材);
  return tags.length ? tags : ['日常百货/数码'];
}

function shopBroadCategories(state) {
  const custom = listOf(state.系统?.商店?.分类标签)
    .map(normalizeCategory)
    .filter((x) => x && x !== '全部' && !BODY_TAG_SET.has(x) && !SHOP_GENRES.includes(x));
  return [...new Set([...SHOP_BROAD, ...custom])];
}

function shopBodyTags() {
  return SHOP_BODY;
}

const SPECIAL_KEYS = new Set(['类型', '数量', '上限', '当前', '当前值', '使用次数', '剩余', '总节数', '当前节数', '当前尺寸', '当前大小', '任务进度', '任务阶段', '进度', '编号', '唯一编号', '钥匙持有者', '持有者', '档位', '电量', '精液来源', '来源', '持久效果', '身体效果', '绑定', '唯一', '不可交易', '说明']);

function specialOf(item) {
  const s = item?.特殊;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const hasTrackable = Object.entries(s).some(([key, value]) => {
    if (key === '类型' || key === '说明' || value == null || value === '') return false;
    return SPECIAL_KEYS.has(key) || /数|量|度|进度|上限|编号|来源|档位|电量/.test(key);
  });
  return hasTrackable ? s : null;
}

function isSpecialItem(item) {
  return Boolean(specialOf(item));
}

function matchesShopFilter(item, ui) {
  const cats = arr(ui.shopCats);
  const body = arr(ui.shopBody);
  const genres = arr(ui.shopGenres);
  const catOk = !cats.length || cats.includes(normalizeCategory(item.类目));
  const bodyOk = !body.length || listOf(item.部位标签).some((x) => body.includes(x));
  const genreOk = !genres.length || genres.some((x) => genresOf(item).includes(x));
  return catOk && bodyOk && genreOk;
}

function shopItemCard(item) {
  const itemId = item.编号 || item.名称;
  return `<article class="hq-shop-item" data-item="${esc(itemId)}">
    <div class="hq-shop-head"><b>${esc(item.名称)}</b><span>${esc(item.价格 ?? 0)} CR</span></div>
    <p>${esc(item.简介 || '')}</p>
    <div class="hq-pill-row">${pill(normalizeCategory(item.类目), 'muted')}${listOf(item.部位标签).map((t) => pill(t, 'muted')).join('')}${pill(item.状态 || '在售', 'ok')}</div>
    <div class="hq-shop-foot"><small>库存 ${esc(item.库存 ?? '?')}${item.效果 ? ` · ${esc(item.效果)}` : ''}<br>题材：${esc(genresOf(item).join('、'))}</small><div class="hq-c1-controls"><button class="hq-btn hq-btn-xs" data-action="buy" data-id="${esc(itemId)}">兑换</button><button class="hq-btn hq-btn-xs hq-btn-danger hq-shop-delete" data-action="shop-delete-item" data-id="${esc(itemId)}">删除</button></div></div>
  </article>`;
}

function renderBag(state, filter = '全部') {
  const bag = arr(state.系统?.商店?.背包);
  const visible = bag.filter((item) => {
    if (filter === '穿戴中') return isWorn(item);
    if (filter === '未装备') return !isWorn(item);
    if (filter === '特殊') return isSpecialItem(item);
    return true;
  });
  return `<div class="hq-shop-top"><p>背包 ${bag.length} 件 · 当前 ${visible.length} 件 · 只显示已经拥有的物品 · 改描述会同步下一轮正文</p></div>
    <div class="hq-bag-grid">${visible.map((item) => `<article class="hq-bag-item">
      <div class="hq-shop-head"><b>${esc(item.名称)}</b><span>×${esc(item.数量 ?? 1)}</span></div>
      <p>${esc(item.描述 || '')}</p>
      <div class="hq-pill-row">${pill(normalizeCategory(item.类目), 'muted')}${pill(item.状态 || '未装备', isWorn(item) ? 'ok' : 'muted')}${item.描述已改 ? pill('已改描述', 'ok') : ''}</div>
      ${isSpecialItem(item) ? `<div class="hq-special">${specialRows(specialOf(item))}</div>` : ''}
      <div class="hq-bag-foot"><small>题材：${esc(genresOf(item).join('、'))}</small><button class="hq-btn hq-btn-xs" data-action="edit-item" data-name="${esc(item.名称)}">改描述</button></div>
    </article>`).join('') || `<p class="hq-muted">${filter === '全部' ? '背包为空。' : `背包里没有「${filter}」的物品。`}</p>`}</div>`;
}

function filterChip(label, kind, value, active, action = 'shop-filter') {
  return `<button class="${active ? 'active' : ''}" data-action="${action}" data-kind="${esc(kind)}" data-value="${esc(value)}">${esc(label)}</button>`;
}

function tagRow(label, values, selected, kind, allLabel, action = 'shop-filter') {
  const active = new Set(arr(selected));
  return `<div class="hq-tag-row"><span class="hq-tag-label">${esc(label)}</span>${allLabel
    ? filterChip(allLabel, kind, '', !active.size, action)
    : ''}${values.map((value) => filterChip(value, kind, value, active.has(value), action)).join('')}</div>`;
}

function renderShopTab(state, ui) {
  const shelf = arr(state.系统?.商店?.货架);
  const visible = shelf.filter((item) => matchesShopFilter(item, ui));
  const view = ui.shopView || 'shop';
  const bagFilter = ui.bagFilter || '全部';
  const broad = shopBroadCategories(state);
  const body = shopBodyTags();
  const genres = SHOP_GENRES;
  const selectedCats = new Set(arr(ui.shopCats));
  const selectedBody = new Set(arr(ui.shopBody));
  const selectedGenres = new Set(arr(ui.shopGenres));
  const genCats = new Set(arr(ui.genCats));
  const genBody = new Set(arr(ui.genBody));
  const genGenres = new Set(arr(ui.genGenres));
  const bagFilters = ['全部', '穿戴中', '未装备', '特殊'];
  const shopRows = `${tagRow('大类', broad, ui.shopCats, 'broad', '全部')}
    ${tagRow('部位', body, ui.shopBody, 'body', '全部部位')}
    ${tagRow('题材', genres, ui.shopGenres, 'genre', '全部题材')}`;
  const genRows = `${tagRow('大类', broad, ui.genCats, 'cat', '', 'gen-tag')}
    ${tagRow('部位', body, ui.genBody, 'body', '', 'gen-tag')}
    ${tagRow('题材', genres, ui.genGenres, 'genre', '', 'gen-tag')}`;
  const filterNote = `${[...selectedCats.size ? [`大类 ${[...selectedCats].join(' / ')}`] : [], ...(selectedBody.size ? [`部位 ${[...selectedBody].join(' / ')}`] : []), ...(selectedGenres.size ? [`题材 ${[...selectedGenres].join(' / ')}`] : [])].join(' · ') || '未筛选'} · 标签可左右滑动`;
  return `<div class="hq-shopbar"><div class="hq-segmented hq-shop-switch"><button class="${view === 'shop' ? 'active' : ''}" data-action="shop-view" data-view="shop">商店</button><button class="${view === 'bag' ? 'active' : ''}" data-action="shop-view" data-view="bag">背包</button></div><span class="hq-note">货架 ${shelf.length} / 100</span></div>
    ${view === 'bag'
      ? `<div class="hq-tagbar">${bagFilters.map((filter) => `<button class="${filter === bagFilter ? 'active' : ''}" data-action="bag-filter" data-filter="${esc(filter)}">${esc(filter)}</button>`).join('')}</div>${renderBag(state, bagFilter)}`
      : `<div class="hq-tag-groups">${shopRows}</div>
      <p class="hq-filter-note">${esc(filterNote)}</p>
      ${section('商店', `<div class="hq-economy-legend">${ECONOMY_ANCHORS.shopTiers.map((t) => `<span class="hq-econ-pill"><b>${esc(t.tier)}</b> ${esc(t.range)}CR</span>`).join('')}</div>
      <div class="hq-shop-list">${visible.map(shopItemCard).join('') || '<p class="hq-muted">当前筛选没有商品。</p>'}</div>`, `<span class="hq-note">当前显示 ${visible.length} 件 · 锚点 Lv.1–Lv.5（100–10,000 积分）</span>`)}
      ${section('生成商品', `<div class="hq-gen">
        <div class="hq-tag-groups hq-gen-groups">${genRows}</div>
        <div class="hq-gen-custom"><input data-field="gen-custom" placeholder="自定义大类，例如 制服配件" value="${esc(ui.genCustom || '')}"><button class="hq-btn hq-btn-xs" data-action="gen-add-tag">加入大类</button></div>
        <label class="hq-field"><span>大致方向 / 需求描述</span><textarea data-field="gen-desc" rows="3" placeholder="例：高叉紧身衣，黑色，腰侧镂空，适合穿在衬衫里面">${esc(ui.genDesc || '')}</textarea></label>
        <div class="hq-gen-foot"><label class="hq-field hq-field-inline"><span>数量</span><input data-field="gen-count" type="number" min="1" max="10" value="${esc(ui.genCount || 2)}"></label><label class="hq-field hq-field-inline"><span>单件字数</span><input data-field="gen-words" type="number" min="100" max="3000" step="50" value="${esc(ui.genWords || 600)}"></label><button class="hq-btn" data-action="shop-fill-query">填入 ${esc(ui.genCount || 2)} 件补货指令</button><button class="hq-btn hq-btn-primary" data-action="gen-run" ${ui.genBusy ? 'disabled' : ''}>${ui.genBusy ? '生成中…' : '让 AI 生成商品'}</button></div>
        <p class="hq-note">严格输出指定数量；每件说明不少于 ${esc(ui.genWords || 600)} 字，定价参照 Lv.1–Lv.5（100–10,000 积分），只有带可追踪状态的商品才输出「特殊」。</p>
        ${ui.genError ? `<p class="hq-error">${esc(ui.genError)}</p>` : ''}
      </div>`, `<span class="hq-note">大类 / 部位 / 题材 → AI 扩写</span>`)}
    `}`;
}

function buildItemPrompt({ cats, body, genres, desc, count, words = 600 }) {
  const tags = [...cats, ...body, ...genres];
  const minWords = Math.min(3000, Math.max(100, Number(words) || 600));
  return [
    '你是角色卡《宿主调教系统》的商品设计师，只输出商品 JSON 数组，不写解释、不使用代码围栏。',
    `严格输出 ${count} 件商品，每件商品的说明不少于 ${minWords} 字！详细描写其外观材质工艺、穿戴或使用方式、作用于人体或现实后的微观生理/心理反应机制，以及在聊天正文中对目标角色使用后的具体戏剧性效果。严格按照需要的格式输出。`,
    `每件商品字段：名称、类目、部位标签（数组）、题材（数组）、简介（不少于 ${minWords} 字）、价格（整数 积分，遵循新经济锚点：Lv.1 消耗品 100-300 / Lv.2 常规装扮 300-800 / Lv.3 进阶装备药剂 800-1800 / Lv.4 深度改造契约 2000-4500 / Lv.5 终局奇物 5000-10000）、库存（整数）、效果（一句话）、特殊（对象，没有就写 {}）。`,
    '类目只能取用户选中的大类；部位标签只放身体部位，不要放“上装/下装/道具/饰品”等大类；题材只放用户选中的题材。',
    '只有具备可追踪状态的商品才输出特殊对象：数量/上限/来源、任务进度/节数、绑定/唯一编号、档位/电量、持久化身体效果。普通商品特殊写 {}。',
    `用户选择标签：${tags.join('、') || '未选择'}`,
    `大类：${cats.join('、') || '未选择'}；部位：${body.join('、') || '未选择'}；题材：${genres.join('、') || '未选择'}`,
    `需求描述：${desc}`,
    '只输出 JSON 数组，例如：[{"名称":"...","类目":"上装","部位标签":["胸部","腰部"],"题材":["日常百货/数码"],"简介":"...","价格":420,"库存":1,"效果":"...","特殊":{}}]',
  ].join('\n');
}

function parseGeneratedItems(raw, { cats, body, genres, count, words = 600 }) {
  const minWords = Math.min(3000, Math.max(100, Number(words) || 600));
  const text = String(raw || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const bodyText = fenced ? fenced[1] : text;
  const start = bodyText.indexOf('[');
  const end = bodyText.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed;
  try { parsed = JSON.parse(bodyText.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, count).map((x, i) => {
    const name = String(x.名称 || x.name || '').trim();
    const intro = String(x.简介 || x.description || '').trim();
    if (!name || intro.length < Math.floor(minWords * 0.8)) return null;
    const itemTags = (Array.isArray(x.部位标签) ? x.部位标签.map(String) : []).filter((x) => BODY_TAG_SET.has(x));
    const itemGenres = listOf(x.题材).filter((x) => SHOP_GENRES.includes(x));
    const special = specialOf({ 特殊: x.特殊 }) || {};
    const mergedGenres = [...new Set([...itemGenres, ...genres])];
    return {
      编号: `GEN-${Date.now()}-${i}`,
      名称: name,
      类目: normalizeCategory(x.类目 || cats[0] || '未分类'),
      部位标签: [...new Set([...itemTags, ...body])],
      题材: mergedGenres.length ? mergedGenres : ['日常百货/数码'],
      简介: intro,
      价格: Math.max(0, Number(x.价格) || 0),
      库存: Math.max(0, Number(x.库存) || 1),
      效果: String(x.效果 || ''),
      状态: '在售',
      特殊: special,
    };
  }).filter(Boolean);
}

function demoGeneratedItems({ cats, body, genres, desc, count, words = 600 }) {
  const base = cats[0] || '道具';
  const sub = body[0] || '定制';
  const targetWords = Math.min(3000, Math.max(100, Number(words) || 600));
  const names = [`${sub}·${base}`, `定制${base}`, `夜用${base}`];
  return Array.from({ length: count }, (_, i) => {
    const name = names[i] || `${sub}${base} ${i + 1}`;
    let intro = `外观上，它以「${desc || `${sub}${base}`}」为核心，主体采用半哑光弹力织物与极细金属扣件拼接，边缘用同色包边压出窄幅轮廓，内里是一层贴肤的柔软衬里；接缝被移到不显眼的位置，正面只留下连续、干净的线条。工艺上，受力位置做了双层回针，扣件可以微调半寸，既能贴合身体，也不会在动作时突然松开。穿戴时先把肩带或束带放松，再从下往上收拢，最后扣住侧边的暗扣；调整好松紧后，外层衣物可以自然遮住大半结构，只露出一点材质差异。贴身之后，压迫感会先落在皮肤表面，随后变成持续、细小的热度；呼吸变深时，边缘会随着胸廓轻轻移动，敏感的人会开始在意每一次摩擦。心理上，它把“穿着”变成一件需要被记住的事：知道自己在衣服下面藏着什么，表情会先于动作露出破绽。放进正文时，它适合用在出门前的整理、被人从身后扶住腰、或隔着衣料被随口问一句的瞬间；不需要直接写穿帮，只要让角色的停顿、耳根和呼吸替它说话。它并不替角色做决定，只把选择推到更近的地方。`;
    const pad = '在进一步的贴身交互中，表面微温的镀层会逐步贴合肌肤肌理，随着行动幅度带来若即若离的轻触提示；当外部视线扫过时，这种唯有穿戴者与知情人了解的隐秘张力，会把每一秒克制都转化成更清晰的羞耻与服从暗示。';
    while (intro.length < targetWords) intro += pad;
    return {
      编号: `GEN-${Date.now()}-${i}`,
      名称: name,
      类目: base,
      部位标签: [...body],
      题材: genres.length ? [...genres] : ['日常百货/数码'],
      简介: intro,
      价格: 180 + i * 40,
      库存: 1,
      效果: '贴身穿着时放大触感与羞耻感',
      状态: '在售',
      特殊: i === count - 1 && count > 1 ? { 类型: '计数', 使用次数: 0, 上限: 3 } : {},
    };
  });
}

function formatC1Time(value) {
  if (!value) return '未运行';
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return String(value); }
}

function renderC1(state, ui) {
  const c = state.系统?.C1 || {};
  const busy = Boolean(ui?.c1?.busy || ui?.status?.busy);
  const statusText = busy ? '自动补记中' : (c.最后结果 || '未运行');
  return `<div class="hq-c1">
    <div class="hq-c1-head"><span class="hq-c1-dot ${c.启用 ? 'on' : ''}"></span><b>${c.启用 ? 'C1 已启用' : 'C1 未启用'}</b><span class="hq-pill ${c.启用 ? 'ok' : 'muted'}">${c.自动 ? '自动触发' : '仅手动'}</span><span class="hq-c1-count">${esc(c.运行次数 || 0)} 次</span></div>
    <p class="hq-note">新角色回复后，读取最近几层对话，生成 JSON 补丁，校验后写入插件 localStorage。不会自动改卡内 MVU，也不发送正文。</p>
    <div class="hq-c1-controls">
      <button class="hq-btn hq-btn-xs ${c.启用 ? '' : 'hq-btn-primary'}" data-action="c1-toggle">${c.启用 ? '关闭 C1' : '开启 C1'}</button>
      <button class="hq-btn hq-btn-xs" data-action="c1-auto">${c.自动 ? '改为仅手动' : '改为自动'}</button>
      <label class="hq-c1-cool">冷却
        <select data-action="c1-cooldown">${[2, 4, 8, 12].map((n) => `<option value="${n}" ${Number(c.冷却秒) === n ? 'selected' : ''}>${n}s</option>`).join('')}</select>
      </label>
      <button class="hq-btn hq-btn-xs" data-action="c1-run" ${busy ? 'disabled' : ''}>立即补记</button>
      <button class="hq-btn hq-btn-xs" data-action="c1-undo">撤销上次</button>
    </div>
    <div class="hq-sync-box hq-c1-status"><b>${esc(statusText)}</b><p>${esc(ui?.status?.message || '等待下一条角色回复。')}</p><small>最后运行 ${esc(formatC1Time(c.最后运行))} · ${c.最后处理消息 ? `消息 ${esc(String(c.最后处理消息).slice(0, 22))}` : '尚未处理消息'}</small></div>
  </div>`;
}

function ensureC3Day(c3) {
  const today = new Date().toISOString().slice(0, 10);
  if (!c3) return;
  if (c3.日期 !== today) {
    c3.日期 = today;
    c3.今日次数 = 0;
    c3.今日尝试 = 0;
    c3.累计字符 = 0;
  }
}

function renderC3(state, ui) {
  const c3 = state.系统?.C3 || {};
  ensureC3Day(c3);
  const busy = Boolean(ui?.c1?.busy || ui?.status?.busy);
  const budget = `${Math.min(Number(c3.今日次数) || 0, Number(c3.每日上限) || 40)} / ${Number(c3.每日上限) || 40}`;
  const audit = Array.isArray(c3.审计) ? c3.审计.slice(-3).reverse() : [];
  const status = ui?.c3Status || (c3.启用 ? '护栏待命' : '稳定层关闭');
  return `<div class="hq-c3">
    <div class="hq-c3-head"><span class="hq-c3-dot ${c3.启用 ? 'on' : ''}"></span><b>${c3.启用 ? 'C3 稳定层已启用' : 'C3 稳定层关闭'}</b><span class="hq-pill ${c3.启用 ? 'ok' : 'muted'}">今日 ${budget}</span><span class="hq-c1-count">冲突 ${esc(c3.冲突 || 0)}</span></div>
    <p class="hq-note">C3 记录每日逻辑补记预算与独立 API 调用遥测（尝试 ${esc(c3.今日尝试 || 0)} 次 · 字符 ${esc(c3.累计字符 || 0)} · 最近 ${esc(c3.最近耗时ms || 0)}ms），不写卡内 MVU。</p>
    <div class="hq-c3-grid">
      <div><span>每日自动预算</span><select data-action="c3-budget">${[10, 20, 40, 80].map((n) => `<option value="${n}" ${Number(c3.每日上限) === n ? 'selected' : ''}>${n} 次</option>`).join('')}</select></div>
      <div><span>失败重试</span><b>${Number(c3.重试?.最大) || 0} 次</b></div>
      <div><span>状态</span><b>${esc(status)}</b></div>
      <div><span>最近审计</span><b>${audit.length ? `${audit.length} 条` : '无'}</b></div>
    </div>
    <div class="hq-c1-controls">
      <button class="hq-btn hq-btn-xs" data-action="c3-toggle">${c3.启用 ? '关闭稳定层' : '开启稳定层'}</button>
      <button class="hq-btn hq-btn-xs" data-action="c3-clear-audit">清空审计</button>
      <span class="hq-note">${busy ? '补记运行中；C3 会在应用前检查状态版本。' : 'C1 关闭时 C3 不触发；手动补记仍可用。'}</span>
    </div>
    <div class="hq-c3-audit">${audit.map((row) => `<div class="hq-c3-row"><span>${esc(formatC1Time(row.时间))}</span><b>${esc(row.结果 || (row.冲突 ? '冲突' : '已运行'))}</b><small>${esc(row.模式 || 'auto')} · 应用 ${esc(row.应用 || 0)} · 拒绝 ${esc(row.拒绝 || 0)}${row.冲突 ? ' · 冲突' : ''}</small></div>`).join('') || '<p class="hq-muted">还没有 C3 审计记录。</p>'}</div>
  </div>`;
}

function renderC2(state, ui) {
  const c2 = state.系统?.C2 || {};
  const bridge = ui?.c2 || {};
  const connected = Boolean(bridge.stat);
  const writable = Boolean(bridge.writable);
  const busy = Boolean(bridge.busy || ui?.c1?.busy);
  const status = ui?.c2Status || c2.最后结果 || '未连接';
  const rows = Array.isArray(bridge.diff?.rows) ? bridge.diff.rows.slice(0, 3) : [];
  return `<div class="hq-c2">
    <div class="hq-c2-head"><span class="hq-c2-dot ${c2.启用 ? 'on' : ''}"></span><b>${c2.启用 ? 'C2 旧版兼容桥已启用' : 'C2 旧版兼容桥关闭'}</b><span class="hq-pill ${writable ? 'ok' : 'muted'}">${writable ? '可写卡' : '只读镜像'}</span><span class="hq-c1-count">差异 ${esc(c2.差异 || 0)}</span></div>
    <p class="hq-note">（旧版兼容参考；推荐使用上方【P3 一次性旧档迁移】导入，不再长期双写。）</p>
    <div class="hq-c2-grid">
      <div><span>连接</span><b>${connected ? '已读取最新楼层' : '未读取'}</b></div>
      <div><span>模式</span><b>${esc(c2.模式 || '只读')}</b></div>
      <div><span>卡片哈希</span><b>${esc(String(c2.卡片哈希 || '—').slice(0, 10))}</b></div>
      <div><span>最后同步</span><b>${esc(formatC1Time(c2.最后同步))}</b></div>
    </div>
    <div class="hq-segmented hq-c2-mode">
      <button class="${c2.模式 !== '可写' ? 'active' : ''}" data-action="c2-mode" data-mode="只读">只读镜像</button>
      <button class="${c2.模式 === '可写' ? 'active' : ''}" data-action="c2-mode" data-mode="可写">允许写卡</button>
    </div>
    <div class="hq-c1-controls">
      <button class="hq-btn hq-btn-xs ${c2.启用 ? '' : 'hq-btn-primary'}" data-action="c2-toggle">${c2.启用 ? '关闭 C2' : '开启 C2'}</button>
      <button class="hq-btn hq-btn-xs" data-action="c2-read" ${busy ? 'disabled' : ''}>读取卡片</button>
      <button class="hq-btn hq-btn-xs" data-action="c2-mirror" ${connected && !busy ? '' : 'disabled'}>同步到插件</button>
      <button class="hq-btn hq-btn-xs" data-action="c2-write" ${connected && writable && c2.模式 === '可写' && !busy ? '' : 'disabled'}>写入卡片</button>
      <button class="hq-btn hq-btn-xs" data-action="c2-undo" ${bridge.snapshot && !busy ? '' : 'disabled'}>撤销写卡</button>
    </div>
    <div class="hq-sync-box hq-c2-status"><b>${esc(status)}</b><p>${esc(ui?.c2Message || '先读取卡片，再选择镜像或显式写卡。')}</p><small>最后读取 ${esc(formatC1Time(c2.最后读取))} · 已写 ${esc(c2.写入次数 || 0)} 次</small></div>
    ${rows.length ? `<div class="hq-c2-diff">${rows.map((row) => `<div class="hq-c2-row"><span>${esc(row.label)}</span><b>卡 ${esc(String(row.card ?? '—').slice(0, 28))}</b><small>插件 ${esc(String(row.plugin ?? '—').slice(0, 28))}</small></div>`).join('')}</div>` : '<p class="hq-muted">没有字段差异；先读取卡片。</p>'}
  </div>`;
}

function renderSystem(state, ui) {
  const primary = state.系统?.主推主题 || '';
  const primaryMeta = themeMeta(state, primary || 'core');
  const allThemes = obj(state.系统?.主题线);
  const bwSet = new Set(['dog_wife', 'horse_wife', 'dragon_wife', 'pig_wife']);
  const standaloneIds = Object.keys(allThemes).filter((id) => !bwSet.has(id) && allThemes[id]?.分组 !== '兽妻线');
  const activeStandalone = standaloneIds.filter((id) => allThemes[id]?.状态 === '激活' || primary === id);
  const dormantStandalone = standaloneIds.filter((id) => !activeStandalone.includes(id));
  const bwStatus = deriveBeastWifeStatus(state);
  const anyBwActive = bwStatus.branches.some((b) => b.active) || bwStatus.branches.some((b) => b.id === primary);
  const unregisterDlc = Object.values(DLC_THEME_CATALOG).filter((d) => !allThemes[d.id]);
  const stageEng = obj(state.世界?.剧情引擎);
  const curStage = stageEng.当前阶段 || '和平日常';
  const locked = Boolean(stageEng.锁死当前阶段);
  const nextPreset = stageEng.下一阶段预设 || '自由无干预';

  const clues = arr(state.系统?.线索簿);
  const clueFilter = ui?.clueFilter || 'all';
  const visibleClues = clues.filter((c) => clueFilter === 'all' || c.状态 === clueFilter);
  const addClueForm = ui?.addingClue
    ? `<div class="hq-inline-form">
        <div class="hq-form-grid">
          <label>线索标题<input data-field="clue-new-title" placeholder="例：夜潮沙龙金曜暗语" value="${esc(ui.newClueTitle || '')}"></label>
          <label>来源<input data-field="clue-new-source" placeholder="例：传单 / 窃听" value="${esc(ui.newClueSource || '')}"></label>
          <label>关联地点<input data-field="clue-new-loc" placeholder="例：旧港区三号码头" value="${esc(ui.newClueLoc || '')}"></label>
          <label>相关主题<input data-field="clue-new-theme" placeholder="例：异种肉便器" value="${esc(ui.newClueTheme || '')}"></label>
        </div>
        <label class="hq-field"><span>情报摘要</span><textarea data-field="clue-new-summary" rows="2" placeholder="简述该传闻或支线契机…">${esc(ui.newClueSummary || '')}</textarea></label>
        <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="clue-add-save">写入线索簿</button><button class="hq-btn hq-btn-xs" data-action="clue-toggle-add">取消</button></div>
      </div>`
    : '';
  const clueCards = visibleClues.map((c, idx) => {
    const cid = c.id || `clue-${idx}`;
    const tone = c.状态 === '已触发' ? 'ok' : (c.状态 === '已忽略' ? 'muted' : 'gold');
    return `<article class="hq-clue-card ${c.状态 === '已忽略' ? 'is-muted' : ''}" data-clue="${esc(cid)}">
      <div class="hq-clue-head">
        <div><b>${esc(c.标题 || '未命名线索')}</b>${pill(c.状态 || '待探索', tone)}</div>
        <div class="hq-c1-controls">
          <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="clue-trigger" data-id="${esc(cid)}">立即触发</button>
          <button class="hq-btn hq-btn-xs" data-action="clue-status" data-id="${esc(cid)}">切换状态</button>
          <button class="hq-btn hq-btn-xs hq-btn-danger" data-action="clue-delete" data-id="${esc(cid)}">移除</button>
        </div>
      </div>
      <div class="hq-clue-meta">
        ${c.地点 ? `<span>地点：${esc(c.地点)}</span>` : ''}
        ${c.来源 ? `<span>来源：${esc(c.来源)}</span>` : ''}
        ${c.相关主题 ? `<span>主题：${esc(c.相关主题)}</span>` : ''}
        ${c.记录时间 ? `<span>${esc(c.记录时间)}</span>` : ''}
      </div>
      <p class="hq-desc">${esc(c.摘要 || '无补充说明')}</p>
    </article>`;
  }).join('') || '<p class="hq-muted">当前筛选下没有线索记录；正文出现的未探索传闻与钩子会自动或手动存入此处。</p>';

  const pastTasks = arr(state.系统?.过往任务);

  return `
    ${section('剧情驱动引擎（阶段控制器 & 阶段锁）', `<div class="hq-stage-engine ${locked ? 'is-locked' : ''}">
      <div class="hq-stage-top">
        <div>
          <span class="hq-eyebrow">STAGE CONTROLLER & STAGE LOCK</span>
          <b>当前阶段：${esc(curStage)}</b>
          <small class="hq-note">${esc(STORY_STAGES.find((s) => s.id === curStage)?.desc || '')}</small>
        </div>
        <button class="hq-btn ${locked ? 'hq-btn-danger' : 'hq-btn-primary'}" data-action="story-toggle-lock">${locked ? '🔒 已锁死（点击解锁）' : '🔓 未锁定（点击锁死）'}</button>
      </div>
      ${locked ? '<p class="hq-lock-warn">阶段锁已开启：AI 严禁擅自推进至下一大阶段、转场或强行收尾，且侧车无法改写当前阶段。</p>' : ''}
      <div class="hq-stage-grid">${STORY_STAGES.map((st) => `<button class="hq-stage-pill ${curStage === st.id ? 'active' : ''}" data-action="story-set-stage" data-stage="${esc(st.id)}" title="${esc(st.desc)}">${esc(st.label)}</button>`).join('')}</div>
      <div class="hq-form-grid">
        <label>下一阶段倾向预设<select data-field="story-next-stage">${STORY_STAGES.map((st) => `<option value="${esc(st.id)}" ${nextPreset === st.id ? 'selected' : ''}>${esc(st.label)}</option>`).join('')}</select></label>
        <label>导演节奏备注<input data-field="story-note" placeholder="例：保持茶水间拉扯张力，暂不换地图" value="${esc(stageEng.节奏备注 || '')}"></label>
      </div>
      <div class="hq-c1-controls">
        <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="story-sync-deck">同步阶段约束到指令舱</button>
      </div>
    </div>`, `<span class="hq-note">${locked ? '🔒 强锁死生效中' : '节奏可自由流转'}</span>`)}
    ${section('线索簿（随玩随触发 · 传闻与路线钩子）', `<div class="hq-c1-controls" style="margin-bottom:6px">
      <div class="hq-tagbar" style="margin:0">${[['all', '全部'], ['待探索', '待探索'], ['已触发', '已触发'], ['已忽略', '已忽略']].map(([k, lbl]) => `<button class="${clueFilter === k ? 'active' : ''}" data-action="clue-filter" data-filter="${esc(k)}">${lbl}</button>`).join('')}</div>
    </div>
    ${addClueForm}
    <div class="hq-clue-list">${clueCards}</div>`, `<button class="hq-btn hq-btn-xs" data-action="clue-toggle-add">${ui?.addingClue ? '收起' : '+ 新增线索'}</button><span class="hq-note">${clues.filter((c) => c.状态 === '待探索').length} 条待探索</span>`)}
    ${section(`${state.系统?.名称 || '沙盒终端'} · 主题线（按需显现 / 允许零激活）`, `<div class="hq-c1-controls" style="margin-bottom:6px">
      <p class="hq-note" style="margin:0">主推：<b>${esc(primary ? themeDisplayName(primaryMeta, primary) : '自由漫游（零绑定）')}</b>；未触发路线默认收起，不强迫开局绑定。</p>
      ${primary ? `<button class="hq-btn hq-btn-xs" data-action="primary-theme" data-theme="">清空主推（回归自由模式）</button>` : ''}
    </div>
      ${(activeStandalone.length || anyBwActive) ? `<div class="hq-theme-grid">${activeStandalone.map((id) => themeCard(state, id)).join('')}${anyBwActive ? renderBeastWifeCard(state) : ''}</div>` : '<p class="hq-muted">当前无已激活主题线（纯沙盒自由漫游中），可在下方按需激活或动态注册 DLC 路线。</p>'}
      <details class="hq-unrevealed-themes"><summary>未触发 / 休眠路线与动态 DLC 注册（${dormantStandalone.length + (anyBwActive ? 0 : 1)} 项待发现 · ${unregisterDlc.length} 项可扩展）</summary>
        ${(dormantStandalone.length || !anyBwActive) ? `<div class="hq-theme-grid" style="margin-top:7px">${dormantStandalone.map((id) => themeCard(state, id)).join('')}${!anyBwActive ? renderBeastWifeCard(state) : ''}</div>` : ''}
        ${unregisterDlc.length ? `<div class="hq-dlc-bar"><span class="hq-note">动态注册 DLC / 扩展兽妻分支：</span>${unregisterDlc.map((d) => `<button class="hq-btn hq-btn-xs" data-action="dlc-register" data-dlc="${esc(d.id)}">+ ${esc(d.名称)}</button>`).join('')}</div>` : ''}
      </details>`, `<span class="hq-note">零激活兼容 · 支持侧车/手动动态注册 DLC</span>`)}
    ${section('主线任务', `${taskCard(state.系统?.主线任务)}<div class="hq-c1-controls" style="margin-top:6px"><span class="hq-note">新经济锚点：主线 ${ECONOMY_ANCHORS.mainTask} 积分 · 支线 ${ECONOMY_ANCHORS.sideTask} 积分 · 失败扣 ${ECONOMY_ANCHORS.failPenalty} 积分</span><button class="hq-btn hq-btn-xs" data-action="task-archive-main">归档当前主线</button></div>`)}
    ${section('支线任务', `<div class="hq-list">${(state.系统?.支线任务 || []).map((t, i) => `<div class="hq-list-row"><div><b>${esc(t.编号)} ${esc(t.标题)}</b><small>${esc(t.奖励 || '')}${t.惩罚 ? ` · ${esc(t.惩罚)}` : ''}</small></div><div class="hq-c1-controls"><span>${esc(t.时限 || '')}</span><button class="hq-btn hq-btn-xs" data-action="task-archive-side" data-idx="${i}">归档</button></div></div>`).join('') || '<p class="hq-muted">无</p>'}</div>
      <details class="hq-past-tasks"><summary>过往任务归档（默认折叠 · 共 ${pastTasks.length} 条）</summary>
        <div class="hq-past-task-list">${pastTasks.map((pt) => `<div class="hq-past-task-row"><div><b>${esc(pt.编号)} ${esc(pt.标题)}</b>${pill(pt.类型 || '支线', 'muted')}${pill(pt.结局 || '已完成', pt.结局 === '已完成' ? 'ok' : (pt.结局 === '失败' ? 'rose' : 'muted'))}</div><small>${esc(pt.奖惩摘要 || '无补充')}${pt.归档时间 ? ` · ${esc(pt.归档时间)}` : ''}</small></div>`).join('') || '<p class="hq-muted">尚无归档任务。</p>'}</div>
      </details>`)}
    ${section('商店与背包', `<div class="hq-shop-summary"><span>货架 ${arr(state.系统?.商店?.货架).length} 件</span><span>背包 ${arr(state.系统?.商店?.背包).length} 件</span><button class="hq-btn hq-btn-xs" data-action="goto-shop">打开商店</button></div>`)}
    <div class="hq-actions"><button class="hq-btn hq-btn-primary" data-action="open-sync">让 AI 补记状态</button><button class="hq-btn" data-action="open-deck">打开指令舱</button><button class="hq-btn" data-action="open-profile">查看开局档案</button></div>
  `;
}

function renderSettings(state, ui) {
  const cheat = Boolean(state.系统?.作弊模式);
  const autoInject = Boolean(state.系统?.自动注入物品事实);
  const apiCfg = obj(state.系统?.接口设置);
  const mode = apiCfg.模式 || 'follow_main';
  const varApi = obj(apiCfg.变量API);
  const genApi = obj(apiCfg.生成API);
  const modeOptions = [
    ['follow_main', '跟随酒馆主 API'],
    ['shared_custom', '变量与生成共用自定义 API'],
    ['separate', '变量运算 / 商品生成各自独立 API'],
  ];
  const apiFields = (prefix, label, cfg, disabled) => {
    const kind = prefix === 'var' ? 'variable' : 'generation';
    const testNote = ui?.apiTestStatus?.[kind] || '';
    return `<div class="hq-api-card ${disabled ? 'is-disabled' : ''}">
      <div class="hq-api-head"><b>${esc(label)}</b>${pill(cfg.presetMode === 'custom' ? `预设：${cfg.presetName || '自定义'}` : '预设：跟随酒馆主预设', cfg.presetMode === 'custom' ? 'ok' : 'muted')}</div>
      <div class="hq-form-grid">
        <label>Endpoint / URL<input data-field="api-${prefix}-url" placeholder="https://api.example.com/v1" value="${esc(ui[`api_${prefix}_url`] ?? cfg.url ?? '')}" ${disabled ? 'disabled' : ''}></label>
        <label>Model<input data-field="api-${prefix}-model" placeholder="例：gemini-2.5-flash / deepseek-chat" value="${esc(ui[`api_${prefix}_model`] ?? cfg.model ?? '')}" ${disabled ? 'disabled' : ''}></label>
        <label>API Key（仅存本地）<input type="password" data-field="api-${prefix}-key" placeholder="留空表示不修改或使用主 API" value="${esc(ui[`api_${prefix}_key`] ?? cfg.key ?? '')}" ${disabled ? 'disabled' : ''}></label>
        <label>预设选用<select data-field="api-${prefix}-presetMode"><option value="follow_main" ${(ui[`api_${prefix}_presetMode`] ?? cfg.presetMode) !== 'custom' ? 'selected' : ''}>跟随主 API 预设</option><option value="custom" ${(ui[`api_${prefix}_presetMode`] ?? cfg.presetMode) === 'custom' ? 'selected' : ''}>独立指定预设</option></select></label>
      </div>
      <label class="hq-field"><span>独立预设名称 / 参数标签</span><input data-field="api-${prefix}-presetName" placeholder="例：紧凑 JSON 补记预设 / 高文采长描预设" value="${esc(ui[`api_${prefix}_presetName`] ?? cfg.presetName ?? '')}"></label>
      <div class="hq-c1-controls">
        <button class="hq-btn hq-btn-xs" data-action="settings-test-api" data-kind="${kind}">测试当前端点连接</button>
        ${testNote ? `<span class="hq-note">${esc(testNote)}</span>` : ''}
      </div>
    </div>`;
  };
  const mp = ui?.migrationPreview;
  const hasBackup = Boolean(getMigrationBackup(ui?.store?.chatId || 'default', typeof localStorage !== 'undefined' ? localStorage : null));
  const cp = ui?.host?.cardProfile?.() || { mode: 'generic', label: '通用 / 未标定角色卡', version: '', legacyMvuDisabled: true };
  const cpTone = cp.mode === 'plugin_managed' ? 'ok' : (cp.mode === 'legacy_mvu' ? 'warn' : 'muted');
  const cpDesc = cp.mode === 'plugin_managed'
    ? '当前角色卡已剥离 MVU 脚本与状态栏占位符，状态数值、商店扣分与 11 页渲染完全由插件接管（正文仅通过【指令舱同步】与侧车核验交互）。'
    : (cp.mode === 'legacy_mvu'
      ? '检测到旧版卡内 MVU 脚本；插件本地商店与指令舱不会主动回写卡内 stat_data，可使用下方「P3 一次性旧档迁移」把旧进度导入插件持久化仓库。'
      : '未检测到专用角色卡声明，插件以独立辅助模式按当前聊天隔离运行。');
  const narrative = obj(state.系统?.叙事设置);
  const curPerson = narrative.人称 || '第三人称';
  const curLength = narrative.篇幅预设 || 'standard';
  const fourChoicesOn = narrative.启用四行动美化 !== false;
  const diceEnabled = state.系统?.开启骰子检定 !== false;
  const world = obj(state.世界);
  const fMode = normalizeFantasyMode(world.幻想模式);
  const eroticInfo = describeWorldEroticLevel(world.色情值 ?? 15);
  const eroticLocked = world.色情值锁定 !== false;
  const termMode = normalizeTerminalMode(state.系统?.投影模式);
  const termDesc = state.系统?.投影自定义描述 || '';
  return `
    ${section('世界观开关与世界色情值（§1）', `<div class="hq-world-ctrl-box">
      <div class="hq-sub-label">幻想世界观模式</div>
      <div class="hq-segmented">${FANTASY_MODES.map((fm) => `<button class="${fMode === fm.id ? 'active' : ''}" data-action="world-fantasy-mode" data-mode="${esc(fm.id)}" title="${esc(fm.desc)}">${esc(fm.id)}</button>`).join('')}</div>
      <p class="hq-note">${esc(FANTASY_MODES.find((fm) => fm.id === fMode)?.desc || '')}</p>
      <label class="hq-slider-row"><span>世界色情值：<b data-role="world-erotic-val">${eroticInfo.value}</b> / 100 · ${pill(eroticInfo.label, eroticInfo.value >= 60 ? 'rose' : (eroticInfo.value >= 40 ? 'gold' : 'jade'))}</span><input type="range" min="0" max="100" step="1" value="${eroticInfo.value}" data-action="world-erotic-slider"></label>
      <p class="hq-note">${esc(eroticInfo.desc)}</p>
      <div class="hq-cheat-box ${eroticLocked ? 'is-on' : ''}">
        <div><b>${eroticLocked ? '世界色情值已锁定（防剧情随意污染风气）' : '允许随大范围事件渐进演化（+1~+5）'}</b><p class="hq-note">锁定时侧车禁止改写世界色情值；解锁后仅重大社会传播事件可微幅推进。</p></div>
        <button class="hq-btn hq-btn-xs ${eroticLocked ? 'hq-btn-primary' : ''}" data-action="toggle-erotic-lock">${eroticLocked ? '解锁演化' : '锁定基线'}</button>
      </div>
      <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="world-sync-deck">同步世界参数到指令舱</button></div>
    </div>`, `<span class="hq-note">${esc(fMode)} · ${eroticInfo.value}/100</span>`)}
    ${section('叙事视角、篇幅预设与交互增强（§12 & §8）', `<div class="hq-narrative-box">
      <div class="hq-sub-label">人称切换（即时同步到指令舱必要事实）</div>
      <div class="hq-segmented">${NARRATIVE_PERSONS.map((p) => `<button class="${curPerson === p.id ? 'active' : ''}" data-action="narrative-person" data-person="${esc(p.id)}">${esc(p.id)}</button>`).join('')}</div>
      <div class="hq-sub-label">模型与计费篇幅预设</div>
      <div class="hq-length-grid">${NARRATIVE_LENGTH_PRESETS.map((lp) => `<button class="hq-length-card ${curLength === lp.id ? 'active' : ''}" data-action="narrative-length" data-preset="${esc(lp.id)}"><b>${esc(lp.label)}</b><span>常规 ${esc(lp.shortRange)}</span><small>${esc(lp.desc)}</small></button>`).join('')}</div>
      <div class="hq-cheat-box ${diceEnabled ? 'is-on' : ''}" style="margin-top:4px">
        <div><b>${diceEnabled ? '本地 1d20 骰子检定：已开启' : '纯叙事模式（已关闭本地骰子检定）'}</b><p class="hq-note">开启后在「角色」页提供战斗交锋 / 脱困拔河 / C10 日常自控真随机 1d20 检定；关闭则退回纯粹 AI 叙事。</p></div>
        <button class="hq-btn hq-btn-xs ${diceEnabled ? 'hq-btn-primary' : ''}" data-action="toggle-dice-check">${diceEnabled ? '切为纯叙事' : '开启骰子检定'}</button>
      </div>
      <div class="hq-cheat-box ${fourChoicesOn ? 'is-on' : ''}">
        <div><b>4 行动抉择交互框美化：${fourChoicesOn ? '开启' : '关闭'}</b><p class="hq-note">自动识别正文末尾【行动抉择】[选项1]–[选项4] 并渲染 2×2 点击卡，点选直接填入酒馆输入框（不自动发送）。</p></div>
        <button class="hq-btn hq-btn-xs ${fourChoicesOn ? 'hq-btn-primary' : ''}" data-action="toggle-action-choices">${fourChoicesOn ? '关闭美化' : '开启美化'}</button>
      </div>
      <div class="hq-c1-controls">
        <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="narrative-sync-deck">同步叙事设置到指令舱</button>
        <button class="hq-btn hq-btn-xs" data-action="copy-action-regex">复制 SillyTavern 4 行动正则脚本 JSON</button>
      </div>
    </div>`, `<span class="hq-note">${esc(curPerson)} · ${esc(NARRATIVE_LENGTH_PRESETS.find((x) => x.id === curLength)?.label || curLength)}</span>`)}
    ${section('当前角色卡协作模式', `<p class="hq-note">${esc(cpDesc)}</p>`, `${pill(cp.label || cp.mode, cpTone)}${cp.version ? ` <span class="hq-note">v${esc(cp.version)}</span>` : ''}`)}
    ${section('API 与预设路由设置', `<p class="hq-note">支持「变量运算（C1/补记）」与「商品/长描述生成」共用酒馆主 API、共用自定义 API，或拆分为两套独立 API；各自预设也可独立指定或跟随主设定。</p>
      <div class="hq-segmented">${modeOptions.map(([k, lbl]) => `<button class="${mode === k ? 'active' : ''}" data-action="settings-api-mode" data-mode="${k}">${lbl}</button>`).join('')}</div>
      <div class="hq-api-grid">
        ${apiFields('var', '变量运算 API（C1 / 状态补记）', varApi, mode === 'follow_main')}
        ${mode === 'separate' ? apiFields('gen', '商品与描述生成 API（长文扩写）', genApi, false) : `<p class="hq-note">${mode === 'follow_main' ? '当前全部走酒馆当前主 API（generateRaw），预设可下方单独微调或一并跟随。' : '当前商品与描述生成将与上方「变量运算 API」共用同一端点与密钥。'}</p>`}
      </div>
      <div class="hq-c1-controls" style="margin-top:8px"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="settings-save-api">保存 API 与预设配置</button></div>`, `<span class="hq-note">${esc(modeOptions.find((x) => x[0] === mode)?.[1] || mode)}</span>`)}
    ${section('后台自动注入控制（默认零注入）', `<div class="hq-cheat-box ${autoInject ? 'is-on' : ''}">
      <div><b>${autoInject ? '已开启后台自动注入物品事实' : '默认关闭（零后台全量注入）'}</b><p class="hq-note">推荐保持关闭，通过顶部【指令舱】按需选择并合并发送操作回执、行动意图与人物/物品事实。</p></div>
      <button class="hq-btn hq-btn-xs ${autoInject ? 'hq-btn-primary' : ''}" data-action="toggle-auto-inject">${autoInject ? '关闭自动注入' : '允许自动注入'}</button>
    </div>`, `<span class="hq-note">${autoInject ? 'HQ_ITEM_FACTS 开启' : '推荐：纯主动发送'}</span>`)}
    ${section('P3 一次性旧档迁移（预览 / 导入 / 回滚）', `<div class="hq-mig-box">
      <p class="hq-note">只读解析旧 MVU（stat_data）或旧版插件存档 JSON，明示冲突与无法自动判定字段（绝不静默归零）。提交前自动创建完整备份，可随时一键回滚。</p>
      <div class="hq-c1-controls">
        <button class="hq-btn hq-btn-xs" data-action="mig-read-mvu">读取卡内 MVU 变量</button>
        <button class="hq-btn hq-btn-xs" data-action="mig-load-demo">载入迁移示例旧档</button>
        <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="mig-preview">生成只读迁移预览</button>
        <button class="hq-btn hq-btn-xs" data-action="mig-rollback" ${hasBackup ? '' : 'disabled'}>回滚至迁移前状态</button>
      </div>
      <label class="hq-field"><span>源数据 JSON（可粘贴或通过上方按钮读取）</span><textarea data-field="mig-json" rows="4" placeholder='{"stat_data":{"宿主":{"姓名":"...","年龄":25}}}' >${esc(ui?.migrationInput || '')}</textarea></label>
      ${ui?.migrationMessage ? `<p class="hq-note">${esc(ui.migrationMessage)}</p>` : ''}
      ${mp && mp.ok ? `<div class="hq-inline-form">
        <div class="hq-mig-stats">
          <div class="hq-mig-stat"><span>可映射</span><b>${mp.summary.mappedCount}</b></div>
          <div class="hq-mig-stat"><span>有差异</span><b>${mp.summary.changedCount}</b></div>
          <div class="hq-mig-stat"><span>无法判定</span><b>${mp.summary.ambiguousCount}</b></div>
          <div class="hq-mig-stat"><span>未识别/丢弃</span><b>${mp.summary.unknownCount + mp.summary.droppedCount}</b></div>
        </div>
        ${mp.alreadyImported ? `<p class="hq-error">提示：当前数据摘要 (${esc(mp.sourceDigest)}) 已在本聊导入过，请勿重复覆盖后续改动。</p>` : ''}
        <div class="hq-mig-detail">
          ${mp.ambiguous.map((a) => `<div><b style="color:#f5b7c5">[无法判定 · 保留原库不填0]</b> ${esc(a.from)}：${esc(a.reason)}</div>`).join('')}
          ${mp.unknown.slice(0, 6).map((u) => `<div><b style="color:#c9b68c">[未识别]</b> ${esc(u.path)}：${esc(u.reason)}</div>`).join('')}
          ${mp.mapped.filter((m) => m.changed).slice(0, 8).map((m) => `<div><b style="color:#8fd19a">[将更新]</b> ${esc(m.to)} ← ${esc(typeof m.value === 'object' ? JSON.stringify(m.value).slice(0, 48) : m.value)}</div>`).join('') || '<div class="hq-muted">可映射项与当前状态一致。</div>'}
        </div>
        <div class="hq-c1-controls">
          <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="mig-commit" ${mp.summary.mappedCount ? '' : 'disabled'}>确认导入（先备份当前档）</button>
        </div>
      </div>` : (mp && mp.error ? `<p class="hq-error">${esc(mp.error)}</p>` : '')}
    </div>`, `<span class="hq-note">${hasBackup ? '有可用回滚备份' : '尚无迁移备份'}</span>`)}
    ${section('自由修改（总作弊开关）', `<div class="hq-cheat-box ${cheat ? 'is-on' : ''}">
      <div><b>${cheat ? '自由修改模式已开启' : '自由修改模式关闭（常规游玩）'}</b><p class="hq-note">开启后将在「肉体」「社交」「性癖与经验」「技能与称号」中开放增删改、加点与性履历编辑入口。</p></div>
      <button class="hq-btn hq-btn-xs ${cheat ? 'hq-btn-primary' : ''}" data-action="toggle-cheat">${cheat ? '关闭作弊编辑' : '开启作弊编辑'}</button>
    </div>`, `<span class="hq-note">${cheat ? '已解锁编辑' : '安全只读'}</span>`)}
    ${section('C1 自动补记', renderC1(state, ui), `<span class="hq-note">${state.系统?.C1?.启用 ? '事件驱动' : '原型阶段'}</span>`)}
    ${section('C3 稳定层', renderC3(state, ui), `<span class="hq-note">${state.系统?.C3?.启用 ? '预算 / 冲突 / 审计' : '已关闭'}</span>`)}
    ${section('C2 旧版卡片桥', renderC2(state, ui), `<span class="hq-note">${state.系统?.C2?.启用 ? '兼容量卡 · 请优先用 P3 迁移' : '已关闭'}</span>`)}
    ${section('沙盒终端存在形态（§3）', `<div class="hq-segmented">${TERMINAL_MODES.map((tm) => `<button class="${termMode === tm.id ? 'active' : ''}" data-action="projection" data-mode="${esc(tm.id)}" title="${esc(tm.desc)}">${esc(tm.id)}</button>`).join('')}</div>
      <p class="hq-note">${esc(TERMINAL_MODES.find((tm) => tm.id === termMode)?.desc || '')}</p>
      ${termMode === '具象投影' ? `<label class="hq-field" style="margin-top:6px"><span>自定义具象投影外观/人格描述</span><input data-field="terminal-custom-desc" placeholder="例：悬浮在肩侧的半透明黑桃几何体 / 淡金色光幕" value="${esc(termDesc)}"></label>` : ''}
      <div class="hq-c1-controls" style="margin-top:6px"><button class="hq-btn hq-btn-xs" data-action="world-sync-deck">同步终端形态到指令舱</button></div>`, `<span class="hq-note">当前：${esc(termMode)}</span>`)}
  `;
}

function taskCard(task) {
  if (!task) return '<p class="hq-muted">无主线任务。</p>';
  return `<div class="hq-task"><div class="hq-task-head"><b>${esc(task.编号)} ${esc(task.标题)}</b><span>${esc(task.时限 || '')}</span></div><p>${esc(task.目标 || '')}</p><div class="hq-task-foot"><span>${esc(task.判定 || '')}</span><span>${esc(task.奖励 || '')}${task.惩罚 ? ` · ${esc(task.惩罚)}` : ''}</span></div></div>`;
}

function equipmentArchive(state) {
  const r = state.系统?.记录 || {};
  const map = new Map();
  for (const item of arr(state.系统?.商店?.背包).filter(isSpecialItem)) {
    map.set(String(item.名称 || ''), {
      名称: item.名称,
      来源: `背包 · ${normalizeCategory(item.类目)}`,
      状态: item.状态 || '未装备',
      特殊: specialOf(item),
      备注: String(item.描述 || '').slice(0, 180),
    });
  }
  for (const item of arr(r.装备档案).filter(isSpecialItem)) {
    const name = String(item.名称 || '');
    if (!map.has(name)) map.set(name, item);
  }
  return [...map.values()];
}

function renderRecords(state) {
  const r = state.系统?.记录 || {};
  const timeline = r.改造时间线 || [];
  const equipment = equipmentArchive(state);
  return `
    ${section('改造时间线', `<div class="hq-timeline">${timeline.map((t) => `<article class="hq-timeline-item"><div class="hq-timeline-dot"></div><div class="hq-timeline-body"><div class="hq-timeline-head"><b>${esc(t.部位 || '未记')}</b><span>${esc(t.时间 || '')}</span></div><p>${esc(t.改造 || '')}</p><div class="hq-pill-row">${pill(t.阶段 || '阶段未记', 'muted')}${pill(t.来源 || '来源未记', 'muted')}${pill(t.状态 || '未记', 'ok')}${(t.标签 || []).map((x) => pill(x, 'violet')).join('')}</div><small>${esc(t.备注 || '')}</small></div></article>`).join('') || '<p class="hq-muted">还没有改造记录。</p>'}</div>`, `<span class="hq-note">只追加 · ${timeline.length} 条</span>`)}
    ${section('装备档案', `<div class="hq-equip-list">${equipment.map((e) => `<article class="hq-equip"><div class="hq-shop-head"><b>${esc(e.名称)}</b><span>${esc(e.状态 || '未记')}</span></div><small>${esc(e.来源 || '')} · 按名称去重</small><div class="hq-special">${specialRows(e.特殊)}</div><p class="hq-note">${esc(e.备注 || '')}</p></article>`).join('') || '<p class="hq-muted">没有需要单独记录的特殊装备。</p>'}</div><p class="hq-note">特殊 = 计数/上限/来源、任务进度/节数、绑定/唯一编号、档位/电量、持久身体效果；普通商品只留在背包。</p>`, `<span class="hq-note">只记录可追踪特殊状态 · ${equipment.length} 件</span>`)}
    ${section('计数', `<div class="hq-list">${(r.计数 || []).map((c) => `<div class="hq-list-row"><span>${esc(c.名称)}</span><b>${esc(c.当前 ?? 0)}${c.上限 ? ` / ${esc(c.上限)}` : ''}</b></div>`).join('') || '<p class="hq-muted">无</p>'}</div>`)}
    ${section('事件', `<div class="hq-list">${(r.事件 || []).map((e) => `<div class="hq-list-row"><span>${esc(e.时间 || '')}</span><b>${esc(e.内容 || '')}</b></div>`).join('') || '<p class="hq-muted">无</p>'}</div>`)}
    ${section('其他记录', `<p class="hq-prose">${esc(r.其他记录 || '无')}</p>`)}
    ${section('系统信息', `<div class="hq-grid-2">${kv('主推主题', themeDisplayName(themeMeta(state, state.系统?.主推主题), '通用核心'))}${kv('激活主题线', (state.系统?.激活主题线 || []).map((id) => themeDisplayName(themeMeta(state, id), id)).join('、'))}${kv('名称', state.系统?.名称)}${kv('等级', state.宿主?.等级)}${kv('货币', `${state.宿主?.积分 ?? 0} 积分`)}${kv('投影模式', state.系统?.投影模式)}</div>`)}
  `;
}

function renderWizard(state, ui) {
  const h = state.宿主 || {};
  const d = obj(h.身体?.身体数据);
  const w = obj(state.世界);
  const nar = obj(state.系统?.叙事设置);
  const draft = ui?.wizardDraft || {};
  const val = (k, fb) => (draft[k] !== undefined ? draft[k] : fb);
  const activePresetId = ui?.wizardPresetId || '';
  const fantasyMode = normalizeFantasyMode(draft.fantasyMode !== undefined ? draft.fantasyMode : w.幻想模式);
  const terminalMode = normalizeTerminalMode(draft.terminalMode !== undefined ? draft.terminalMode : state.系统?.投影模式);
  const diceEnabled = draft.diceEnabled !== undefined ? Boolean(draft.diceEnabled) : (state.系统?.开启骰子检定 !== false);
  const curPerson = val('person', nar.人称 || '第三人称');
  const curLength = val('lengthPreset', nar.篇幅预设 || 'standard');
  const curTheme = val('theme', state.系统?.主推主题 || '');
  const measurements = val('measurements', `${d.基础?.胸围 || d.胸围 || 86} / ${d.基础?.腰围 || d.腰围 || 61} / ${d.基础?.臀围 || d.臀围 || 89}`);

  return `<div class="hq-modal-backdrop" data-action="close-wizard">
    <div class="hq-modal" role="dialog" aria-modal="true" aria-label="建立开局档案">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">OPENING PROFILE / SANDBOX WIZARD</span><h2>建立开局档案（模块化建档）</h2></div><button class="hq-icon-btn" data-action="close-wizard" aria-label="关闭">×</button></div>
      <p class="hq-note">点选预设一键填参，或自由修改下方模块化参数；不默认强制绑定任何主题路线，保存后组装建档指令填入输入框。</p>
      <div class="hq-wizard-presets">
        ${WIZARD_PRESETS.map((pr) => `<button type="button" class="hq-btn hq-btn-xs ${activePresetId === pr.id ? 'hq-btn-primary' : ''}" data-action="wizard-preset" data-preset="${esc(pr.id)}">${esc(pr.label)}<small>·${esc(pr.group)}</small></button>`).join('')}
      </div>
      <div class="hq-form-grid">
        <label>姓名<input name="name" data-wfield="name" value="${esc(val('name', h.姓名 || '林晚'))}" maxlength="24"></label>
        <label>性别<select name="sex" data-wfield="sex">${['女', '男', '双性', '其他'].map((sx) => `<option ${val('sex', h.性别 || '女') === sx ? 'selected' : ''}>${sx}</option>`).join('')}</select></label>
        <label>年龄<input name="age" data-wfield="age" type="number" min="18" max="999" value="${esc(val('age', h.年龄 || 26))}"></label>
        <label>种族<input name="race" data-wfield="race" value="${esc(val('race', h.种族 || '人类'))}" maxlength="30"></label>
        <label>表职业/身份<input name="surfaceJob" data-wfield="surfaceJob" value="${esc(val('surfaceJob', h.身份 || '广告公司文案'))}" maxlength="40"></label>
        <label>里身份/暗面<input name="hiddenJob" data-wfield="hiddenJob" value="${esc(val('hiddenJob', '尚无里身份'))}" maxlength="40"></label>
        <label>身高 (cm)<input name="height" data-wfield="height" type="number" min="120" max="240" value="${esc(val('height', d.基础?.身高 || d.身高 || 168))}"></label>
        <label>体重 (kg)<input name="weight" data-wfield="weight" type="number" min="30" max="200" value="${esc(val('weight', d.基础?.体重 || d.体重 || 51))}"></label>
        <label>罩杯<input name="cup" data-wfield="cup" value="${esc(val('cup', d.基础?.罩杯 || d.罩杯 || 'D'))}" maxlength="6"></label>
        <label>三围 (胸/腰/臀)<input name="measurements" data-wfield="measurements" value="${esc(measurements)}" maxlength="30"></label>
        <label>初始地点<input name="worldPlace" data-wfield="worldPlace" value="${esc(val('worldPlace', w.地点 || '临湾写字楼 17 楼'))}" maxlength="50"></label>
        <label>世界色情值 (0–100)<input name="eroticLevel" data-wfield="eroticLevel" type="number" min="0" max="100" value="${esc(val('eroticLevel', w.色情值 ?? 15))}"></label>
        <label>幻想世界观模式<select name="fantasyMode" data-wfield="fantasyMode">${FANTASY_MODES.map((fm) => `<option value="${esc(fm.id)}" ${fantasyMode === fm.id ? 'selected' : ''}>${esc(fm.label)}</option>`).join('')}</select></label>
        <label>沙盒终端形态<select name="terminalMode" data-wfield="terminalMode">${TERMINAL_MODES.map((tm) => `<option value="${esc(tm.id)}" ${terminalMode === tm.id ? 'selected' : ''}>${esc(tm.label)}</option>`).join('')}</select></label>
        <label>叙事人称<select name="person" data-wfield="person">${NARRATIVE_PERSONS.map((p) => `<option value="${esc(p.id)}" ${curPerson === p.id ? 'selected' : ''}>${esc(p.id)}</option>`).join('')}</select></label>
        <label>篇幅预设<select name="lengthPreset" data-wfield="lengthPreset">${NARRATIVE_LENGTH_PRESETS.map((lp) => `<option value="${esc(lp.id)}" ${curLength === lp.id ? 'selected' : ''}>${esc(lp.label)}</option>`).join('')}</select></label>
        <label>初始关注主题（可选）<select name="theme" data-wfield="theme"><option value="" ${!curTheme ? 'selected' : ''}>自由漫游（零绑定）</option>${THEME_ORDER.map((id) => `<option value="${id}" ${curTheme === id ? 'selected' : ''}>${esc(themeDisplayName(themeMeta(state, id), id))}</option>`).join('')}</select></label>
      </div>
      <div class="hq-c1-controls" style="margin:4px 0">
        <label class="hq-check-inline"><input type="checkbox" name="diceEnabled" data-wfield="diceEnabled" ${diceEnabled ? 'checked' : ''}>开启本地 1d20 骰子检定</label>
      </div>
      <label class="hq-form-wide">女性体质细节<input name="bodyDetail" data-wfield="bodyDetail" value="${esc(val('bodyDetail', h.体质细节 || '女性（敏感体质）'))}" maxlength="120"></label>
      <label class="hq-form-wide">外貌细节<input name="appearance" data-wfield="appearance" value="${esc(val('appearance', h.外貌 || ''))}" maxlength="160"></label>
      <label class="hq-form-wide">初始穿搭<input name="outfit" data-wfield="outfit" value="${esc(val('outfit', ''))}" maxlength="160"></label>
      <label class="hq-form-wide">初始环境气氛<input name="worldEnv" data-wfield="worldEnv" value="${esc(val('worldEnv', w.环境 || ''))}" maxlength="120"></label>
      <label class="hq-form-wide">一句话性格<input name="personality" data-wfield="personality" value="${esc(val('personality', h.性格?.综合描述 || '表面克制，但在高压与注视下容易动摇。'))}" maxlength="120"></label>
      <div class="hq-modal-actions"><button class="hq-btn" data-action="close-wizard">取消</button><button class="hq-btn" data-action="wizard-fill" data-target="textarea">仅组装填入输入框</button><button class="hq-btn hq-btn-primary" data-action="wizard-save">写入档案并填入</button></div>
    </div>
  </div>`;
}

function renderSync(state, status, ui) {
  const cands = arr(ui?.pendingCandidates);
  const tel = ui?.lastTelemetry;
  const candHtml = cands.length
    ? `<div class="hq-cand-list">${cands.map((c, idx) => `<div class="hq-cand-item">
        <div class="hq-deck-item-head">${pill(`待核实 · 置信 ${(Number(c.confidence) || 0).toFixed(2)}`, 'rose')}<b>${esc(c.path)}</b></div>
        <p>${esc(c.op)} ← ${esc(typeof c.value === 'object' ? JSON.stringify(c.value) : c.value)}</p>
        <small class="hq-note">依据：${esc(c.evidence || c.reviewReason || '无')}</small>
        <div class="hq-c1-controls">
          <button class="hq-btn hq-btn-xs hq-btn-primary" data-action="candidate-approve" data-idx="${idx}">确认应用</button>
          <button class="hq-btn hq-btn-xs" data-action="candidate-dismiss" data-idx="${idx}">丢弃</button>
        </div>
      </div>`).join('')}</div>`
    : '';
  return `<div class="hq-modal-backdrop" data-action="close-sync">
    <div class="hq-modal hq-modal-sm" role="dialog" aria-modal="true" aria-label="AI 补记状态">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">SIDE CAR / CANDIDATE</span><h2>AI 补记状态</h2></div><button class="hq-icon-btn" data-action="close-sync" aria-label="关闭">×</button></div>
      <p class="hq-prose">读取最近 6 层对话与当前状态抽取语义候选；高置信自动提交，低置信或缺少依据的候选在此留待确认，绝不静默误写。</p>
      <div class="hq-sync-box"><b>${esc(status?.phase || '待命')}</b><p>${esc(status?.message || '手动触发，最多 40 条操作。')}</p>${tel ? `<small>${esc(tel.transport)} · ${esc(tel.model)} · ${esc(tel.durationMs)}ms · 字符 ${esc(tel.promptChars)}+${esc(tel.responseChars)}</small>` : ''}</div>
      ${candHtml}
      <div class="hq-modal-actions"><button class="hq-btn" data-action="close-sync">关闭</button><button class="hq-btn hq-btn-primary" data-action="sync-run" ${status?.busy ? 'disabled' : ''}>${status?.busy ? '读取中…' : '开始补记'}</button></div>
    </div>
  </div>`;
}

function renderCommandDeck(deck, ui) {
  const preview = deck.preview();
  const typeLabel = { receipt: ['已完成回执', 'ok'], intent: ['行动意图', 'rose'], fact: ['必要事实', 'jade'] };
  const statusLabel = { draft: '草稿', staged: '已填入待发', awaiting_confirm: '发送中', sent: '已发送', failed: '发送失败', unknown: '结果未知(未重发)' };
  const listHtml = deck.entries.map((entry, idx) => {
    const [tText, tTone] = typeLabel[entry.type] || ['条目', 'muted'];
    const editing = ui?.editingDeckId === entry.id;
    return `<div class="hq-deck-item ${entry.status === 'sent' ? 'is-sent' : ''}">
      <div class="hq-deck-item-head">
        <label style="display:inline-flex;align-items:center;gap:4px"><input type="checkbox" data-action="deck-toggle" data-id="${esc(entry.id)}" ${entry.selected !== false ? 'checked' : ''} ${entry.status === 'sent' ? 'disabled' : ''}><b>${esc(entry.title)}</b></label>
        ${pill(tText, tTone)}
        ${pill(statusLabel[entry.status] || entry.status, entry.status === 'sent' ? 'muted' : (entry.status === 'unknown' ? 'rose' : 'gold'))}
      </div>
      ${editing
        ? `<textarea data-field="deck-edit-text" rows="2">${esc(ui.editDeckText ?? entry.text)}</textarea>
           <div class="hq-c1-controls"><button class="hq-btn hq-btn-xs hq-btn-primary" data-action="deck-save-edit" data-id="${esc(entry.id)}">保存文案</button><button class="hq-btn hq-btn-xs" data-action="deck-edit" data-id="${esc(entry.id)}">取消</button></div>`
        : `<p>${esc(entry.text)}</p>`}
      <div class="hq-c1-controls">
        ${entry.status !== 'sent' ? `<button class="hq-btn hq-btn-xs" data-action="deck-move" data-id="${esc(entry.id)}" data-delta="-1" ${idx === 0 ? 'disabled' : ''}>上移</button>
        <button class="hq-btn hq-btn-xs" data-action="deck-move" data-id="${esc(entry.id)}" data-delta="1" ${idx === deck.entries.length - 1 ? 'disabled' : ''}>下移</button>
        <button class="hq-btn hq-btn-xs" data-action="deck-edit" data-id="${esc(entry.id)}">改文案</button>` : ''}
        <button class="hq-btn hq-btn-xs hq-btn-danger" data-action="deck-delete" data-id="${esc(entry.id)}">移除</button>
      </div>
    </div>`;
  }).join('') || '<p class="hq-muted">指令舱暂无待发条目；在商店兑换、保存物品说明或在「社交」点击加入即可积累到此。</p>';

  return `<div class="hq-modal-backdrop" data-action="close-deck">
    <div class="hq-modal" role="dialog" aria-modal="true" aria-label="主动指令舱">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">COMMAND DECK / DEC-070</span><h2>主动剧情指令舱（不自动发送）</h2></div><button class="hq-icon-btn" data-action="close-deck" aria-label="关闭">×</button></div>
      <p class="hq-note">在此勾选、排序或改写本轮随正文携带的「回执 / 行动意图 / 必要事实」。填入输入框时保留你原本写的 RP 正文，不自动发送。</p>
      <div class="hq-c1-controls">
        ${bar(`字数预算（超限禁止截断）`, preview.chars, preview.maxChars, preview.overBudget ? 'rose' : 'gold', `${preview.chars} / ${preview.maxChars} 字`)}
        <label class="hq-c1-cool">上限 <input data-field="deck-budget" type="number" min="400" max="${MAX_DECK_BUDGET}" step="100" value="${esc(ui?.deckBudgetInput ?? deck.maxChars)}" style="width:68px;padding:2px 4px;background:#16130f;color:#efe3cb;border:1px solid rgba(255,255,255,.12);border-radius:4px"></label>
      </div>
      ${ui?.deckError ? `<p class="hq-error">${esc(ui.deckError)}</p>` : ''}
      <div class="hq-deck-list">${listHtml}</div>
      <div class="hq-inline-form">
        <div class="hq-gen-custom"><input data-field="deck-new-intent" placeholder="新增一条【行动意图】，例：趁众人不备暗中开启跳蛋最低档" value="${esc(ui?.deckNewIntent || '')}"><button class="hq-btn hq-btn-xs" data-action="deck-add-intent">+ 加入意图</button></div>
      </div>
      ${preview.text ? `<div class="hq-draft-box"><b>将注入输入框的同步块预览（${preview.selectedCount} 条）</b><pre class="hq-draft-preview">${esc(preview.text)}</pre></div>` : ''}
      <div class="hq-modal-actions">
        <button class="hq-btn" data-action="deck-clear-sent">清除已发送</button>
        <button class="hq-btn" data-action="deck-confirm-sent">核对输入框确认已发</button>
        <button class="hq-btn hq-btn-primary" data-action="deck-stage" ${preview.overBudget || !preview.selectedCount ? 'disabled' : ''}>填入输入框（保留原文）</button>
      </div>
    </div>
  </div>`;
}

function renderProfile(state) {
  const h = state.宿主 || {};
  return `<div class="hq-modal-backdrop" data-action="close-profile">
    <div class="hq-modal" role="dialog" aria-modal="true" aria-label="开局档案">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">OPENING PROFILE</span><h2>当前开局档案</h2></div><button class="hq-icon-btn" data-action="close-profile" aria-label="关闭">×</button></div>
      <pre class="hq-profile-text">${esc(profileText(state))}</pre>
      <div class="hq-modal-actions"><button class="hq-btn" data-action="close-profile">关闭</button><button class="hq-btn hq-btn-primary" data-action="profile-fill">填入输入框</button></div>
    </div>
  </div>`;
}

function renderGearDetail(state, detail) {
  const item = findBagItem(state, detail.name);
  const desc = item?.描述 || item?.简介 || '背包里没有同名物品；当前只记录了衣饰槽位，没有可展开的穿戴说明。';
  return `<div class="hq-modal-backdrop" data-action="close-gear">
    <div class="hq-modal hq-modal-sm" role="dialog" aria-modal="true" aria-label="穿戴详情">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">WORN ITEM / ${esc(detail.slot || '衣饰')}</span><h2>${esc(detail.name || '未命名')}</h2></div><button class="hq-icon-btn" data-action="close-gear" aria-label="关闭">×</button></div>
      <div class="hq-pill-row">${pill(detail.slot || '衣饰', 'muted')}${item ? pill(item.状态 || '未装备', isWorn(item) ? 'ok' : 'muted') : pill('仅槽位记录', 'muted')}</div>
      <p class="hq-detail-desc">${esc(desc)}</p>
      ${item && isSpecialItem(item) ? `<div class="hq-special">${specialRows(specialOf(item))}</div>` : ''}
      <p class="hq-note">${item ? '描述来自背包物品，不在衣饰页重复保存。' : '把同名物品加入背包后，这里会自动显示它的描述与特殊字段。'}</p>
      <div class="hq-modal-actions"><button class="hq-btn" data-action="close-gear">关闭</button>${item ? `<button class="hq-btn" data-action="edit-item" data-name="${esc(item.名称)}">改描述</button><button class="hq-btn hq-btn-primary" data-action="gear-jump-bag">去背包看「穿戴中」</button>` : ''}</div>
    </div>
  </div>`;
}

function renderItemEditor(state, ui) {
  const item = findBagItem(state, ui.editingItem);
  return `<div class="hq-modal-backdrop" data-action="close-item-edit">
    <div class="hq-modal hq-modal-sm" role="dialog" aria-modal="true" aria-label="修改物品描述">
      <div class="hq-modal-head"><div><span class="hq-eyebrow">ITEM DESCRIPTION</span><h2>改描述</h2></div><button class="hq-icon-btn" data-action="close-item-edit" aria-label="关闭">×</button></div>
      <p class="hq-note">${esc(item?.名称 || ui.editingItem || '')}：保存后会写入背包，并在下一轮正文生成时作为物品事实注入；衣饰页直接读取这份新描述。</p>
      <label class="hq-field"><span>物品描述</span><textarea data-field="item-desc" rows="8" placeholder="外观、材质、穿戴方式、使用后的反应……">${esc(ui.editDesc || '')}</textarea></label>
      ${ui.editError ? `<p class="hq-error">${esc(ui.editError)}</p>` : ''}
      <div class="hq-modal-actions"><button class="hq-btn" data-action="close-item-edit">取消</button><button class="hq-btn" data-action="save-item-desc">仅保存</button><button class="hq-btn hq-btn-primary" data-action="item-enqueue-deck">保存并加入指令舱</button></div>
    </div>
  </div>`;
}

function profileText(state) {
  const h = state.宿主 || {};
  const b = h.身体 || {};
  const d = obj(b.身体数据);
  const w = obj(state.世界);
  const nar = obj(state.系统?.叙事设置);
  return composeWizardProfileText({
    name: h.姓名 || '林晚',
    sex: h.性别 || '女',
    age: h.年龄 || 20,
    race: h.种族 || '人类',
    bodyDetail: h.体质细节 || '',
    surfaceJob: h.身份 || '未定',
    height: d.基础?.身高 || b.身高 || d.身高 || 165,
    weight: d.基础?.体重 || b.体重 || d.体重 || 50,
    cup: d.基础?.罩杯 || b.罩杯 || d.罩杯 || 'C',
    measurements: `${d.基础?.胸围 || d.胸围 || 84} / ${d.基础?.腰围 || d.腰围 || 60} / ${d.基础?.臀围 || d.臀围 || 88}`,
    appearance: h.外貌 || d.描述 || '未记录',
    personality: h.性格?.综合描述 || h.性格?.综合 || '待展开',
    worldPlace: w.地点 || '临湾',
    worldEnv: w.环境 || '日常场景',
    fantasyMode: normalizeFantasyMode(w.幻想模式),
    eroticLevel: w.色情值 ?? 15,
    terminalMode: normalizeTerminalMode(state.系统?.投影模式),
    diceEnabled: state.系统?.开启骰子检定 !== false,
    person: nar.人称 || '第三人称',
    lengthPreset: nar.篇幅预设 || 'standard',
    theme: state.系统?.主推主题 || '',
  });
}

class UI {
  constructor({ host, store, epoch = 1 }) {
    this.host = host;
    this.store = store;
    this.epoch = epoch;
    this.disposed = false;
    this.tab = 'role';
    this.open = false;
    this.deck = new CommandDeck(store.chatId);
    this.abortControllers = new Set();
    this.pendingCandidates = [];
    this.lastTelemetry = null;
    this.apiTestStatus = { variable: '', generation: '' };
    this.migrationInput = '';
    this.migrationPreview = null;
    this.migrationMessage = '';
    this.deckNewIntent = '';
    this.deckBudgetInput = this.deck.maxChars || DEFAULT_DECK_BUDGET;
    this.deckError = '';
    this.editingDeckId = null;
    this.editDeckText = '';
    this.status = { phase: '待命', message: 'C3 会在新角色回复后自动补记；也可手动触发。', busy: false };
    this.c1 = { timer: null, pendingKey: '', busy: false, lastReason: '', failedKey: '' };
    this.c3 = { timer: null, retryCount: 0, retryKey: '' };
    this.c3Status = '护栏待命';
    this.c2 = { stat: null, data: null, writable: false, snapshot: null, diff: null, busy: false };
    this.c2Status = '未连接';
    this.c2Message = '先读取卡片，再选择镜像或显式写卡。';
    this.shopView = 'shop';
    this.shopCats = [];
    this.shopBody = [];
    this.shopGenres = [];
    this.bagFilter = '全部';
    this.gearDetail = null;
    this.genCats = [];
    this.genBody = [];
    this.genGenres = [];
    this.genDesc = '';
    this.genCustom = '';
    this.genCount = 2;
    this.genWords = 600;
    this.genBusy = false;
    this.genError = '';
    this.collapsedSections = new Set();
    this.addingSexStat = false;
    this.newSexStatName = '';
    this.newSexStatGroup = '自定义';
    this.addingSexHistory = false;
    this.newSexHistoryName = '';
    this.editingSexHistoryId = null;
    this.editShFirstTarget = null;
    this.editShFirstLoc = null;
    this.editShFirstPart = null;
    this.editShFirstDesc = null;
    this.editShLastTarget = null;
    this.editShLastLoc = null;
    this.editShLastPart = null;
    this.editShLastDesc = null;
    this.genError = '';
    this.editingItem = null;
    this.editDesc = '';
    this.editError = '';
    this.lastItemPrompt = '';
    this.perspectivePose = null;
    this.perspectiveView = { showLiquid: true };
    this.perspectiveHost = new PerspectiveHost();
    this.addingNpc = false;
    this.newNpcName = '';
    this.newNpcRole = '';
    this.newNpcRace = '人类';
    this.newNpcSecret = '';
    this.newNpcStage = '初识';
    this.newNpcAppearance = '';
    this.newNpcQuirk = '';
    this.newNpcImp = '重要';
    this.newNpcPresent = true;
    this.newNpcDesc = '';
    this.editingNpcId = null;
    this.editNpcRole = null;
    this.editNpcRace = null;
    this.editNpcSecret = null;
    this.editNpcStage = null;
    this.editNpcAppearance = null;
    this.editNpcQuirk = null;
    this.editNpcDesc = null;
    this.npcSearch = '';
    this.npcFilter = 'all';
    this.selectedNpcIds = new Set();
    this.expandedNpcId = null;
    this.addingNpcEventId = null;
    this.newNpcEventText = '';
    this.socialDraftNote = '';
    this.diceMode = 'self_control';
    this.diceDc = 13;
    this.dicePressure = 2;
    this.diceFetishLv = 1;
    this.diceTarget = '';
    this.diceThreat = 1;
    this.diceNote = '';
    this.lastDiceRoll = null;
    this.addingHypno = false;
    this.newHypnoTier = '低阶';
    this.newHypnoName = '';
    this.newHypnoMedium = '';
    this.newHypnoTrigger = '';
    this.newHypnoStrength = 40;
    this.newHypnoDuration = '48小时';
    this.newHypnoContent = '';
    this.newHypnoRelease = '';
    this.editingHypnoId = null;
    this.editHypnoTier = null;
    this.editHypnoStrength = null;
    this.editHypnoMedium = null;
    this.editHypnoTrigger = null;
    this.editHypnoContent = null;
    this.editHypnoRelease = null;
    this.addingClue = false;
    this.clueFilter = 'all';
    this.newClueTitle = '';
    this.newClueSource = '';
    this.newClueLoc = '';
    this.newClueTheme = '';
    this.newClueSummary = '';
    this.wizardPresetId = 'modern_office';
    this.wizardDraft = {};
    this.actionChoices = null;
    this.addingFetish = false;
    this.fetishSliceMode = '';
    this.newFetishPresetId = '';
    this.newFetishName = '';
    this.newFetishCat = '综合';
    this.newFetishDesc = '';
    this.newFetishAwake = '';
    this.newFetishLinks = [];
    this.addingSkill = null;
    this.newSkillName = '';
    this.newSkillLevel = 'Lv.1 初窥';
    this.newSkillDesc = '';
    this.root = null;
    this.off = null;
  }

  mount() {
    if (this.root) return;
    const root = document.createElement('div');
    root.className = 'hq-root';
    root.innerHTML = `<button class="hq-launcher" type="button" data-action="open" aria-label="打开宿主调教系统"></button><div class="hq-drawer" hidden></div>`;
    document.body.appendChild(root);
    this.root = root;
    this.off = this.store.subscribe(() => {
      this.renderLauncher();
      if (this.open) this.render();
      this.syncItemPrompt();
    });
    root.addEventListener('click', (event) => this.onClick(event));
    root.addEventListener('change', (event) => this.onChange(event));
    root.addEventListener('input', (event) => this.onInput(event));
    this.renderLauncher();
    this.render();
    this.syncItemPrompt();
    this.actionChoices = new ActionChoicesEnhancer({
      isEnabled: () => this.store?.state?.系统?.叙事设置?.启用四行动美化 !== false,
      onPick: (choice) => {
        if (!choice?.text) return;
        this.fillTextarea(choice.text);
        this.toast(`已填入【${choice.label}】（未自动发送）`);
      },
    });
    this.actionChoices.start();
  }

  renderLauncher() {
    const button = this.root?.querySelector('.hq-launcher');
    if (!button) return;
    const state = this.store.state;
    const id = launcherThemeId(state);
    const meta = themeMeta(state, id);
    const isBeast = id === 'beast_wife' || id === 'dog_wife' || id === 'horse_wife';
    const bw = isBeast ? deriveBeastWifeStatus(state) : null;
    const accent = isBeast ? THEME_ACCENT.beast_wife : (THEME_ACCENT[id] || '#e7c766');
    button.style.setProperty('--hq-accent', accent);
    const iconHtml = isBeast
      ? renderDualIcon(bw.dominantIcon, bw.secondaryIcon, 26)
      : icon(meta.图标 || id, 28);
    const titleLabel = isBeast ? `兽妻线（${bw.dominantId === 'horse_wife' ? '马妻偏重' : '犬妻偏重'}）` : themeDisplayName(meta, '通用核心');
    button.innerHTML = `<span class="hq-launcher-icon">${iconHtml}</span>`;
    button.setAttribute('aria-label', `打开宿主调教系统 · ${titleLabel}`);
    button.title = `宿主调教系统 · ${titleLabel}`;
  }

  unmount() {
    this.disposed = true;
    for (const ctrl of this.abortControllers) {
      try { ctrl.abort(); } catch {}
    }
    this.abortControllers.clear();
    if (this.c1?.timer) clearTimeout(this.c1.timer);
    this.c1.timer = null;
    if (this.c3?.timer) clearTimeout(this.c3.timer);
    this.c3.timer = null;
    try { this.host?.clearPrompt?.('HQ_ITEM_FACTS'); } catch {}
    try { this.perspectiveHost?.dispose?.(); } catch {}
    try { this.actionChoices?.dispose?.(); } catch {}
    this.actionChoices = null;
    try { this.off?.(); } catch {}
    this.off = null;
    this.root?.remove();
    this.root = null;
  }

  createAbortSignal() {
    const ctrl = new AbortController();
    this.abortControllers.add(ctrl);
    return {
      signal: ctrl.signal,
      release: () => this.abortControllers.delete(ctrl),
    };
  }

  openDrawer() {
    this.open = true;
    const drawer = this.root?.querySelector('.hq-drawer');
    if (drawer) {
      drawer.hidden = false;
      requestAnimationFrame(() => drawer.classList.add('is-open'));
    }
    this.render();
  }

  closeDrawer() {
    this.open = false;
    this.perspectiveHost?.pause?.();
    const drawer = this.root?.querySelector('.hq-drawer');
    if (drawer) {
      drawer.classList.remove('is-open');
      setTimeout(() => { if (!this.open) drawer.hidden = true; }, 220);
    }
  }

  render() {
    if (!this.root) return;
    const state = this.store.state;
    const cp = this.host?.cardProfile?.() || {};
    const sysName = state.系统?.名称 || cp.systemName || '沙盒终端';
    const cardName = cp.cardName || '临湾漫游指南';
    const primary = state.系统?.主推主题 || '';
    const primaryMeta = themeMeta(state, primary || 'core');
    const accent = THEME_ACCENT[primary] || '#d9b86a';
    const cheat = Boolean(state.系统?.作弊模式);
    const drawer = this.root.querySelector('.hq-drawer');
    if (!drawer) return;
    const prevTabScroll = this.root.querySelector('.hq-tabs')?.scrollLeft || 0;
    drawer.style.setProperty('--hq-accent', accent);
    setCollapsedSections(this.collapsedSections);
    this.perspectiveHost?.park?.();
    const bodyHtml = renderRegisteredTab(this.tab, state, this, this.host, {
      shop: (s, u) => renderShopTab(s, u),
      system: (s, u) => renderSystem(s, u),
      settings: (s, u) => renderSettings(s, u),
      records: (s) => renderRecords(s),
    });
    const deckCount = this.deck?.activeCount?.() || 0;
    const corruptBanner = this.store.loadStatus === 'corrupt'
      ? `<div class="hq-corrupt-banner"><b>检测到本聊天本地存档损坏（已保留原始受损文本，未用演示数据覆盖）</b><p>你可以先复制/导出原始受损内容排障，或确认重置为空白初始档。当前界面仅内存只读演示。</p><div class="hq-c1-controls"><button class="hq-btn hq-btn-xs" data-action="export-corrupt-raw">复制损坏原文</button><button class="hq-btn hq-btn-xs hq-btn-danger" data-action="reset-corrupt-store">确认重置为空档</button></div></div>`
      : '';
    drawer.innerHTML = `<div class="hq-backdrop" data-action="close"></div>
      <aside class="hq-shell" aria-label="${esc(sysName)}">
        <header class="hq-header">
          <div class="hq-brand"><span class="hq-brand-icon">${icon('core')}</span><div><b>${esc(sysName)}</b><small>${esc(cardName)} · ${esc(themeDisplayName(primaryMeta, '自由漫游'))} · v0.9.5</small></div></div>
          <div class="hq-header-actions"><button class="hq-deck-btn ${deckCount ? 'has-items' : ''}" type="button" data-action="open-deck" title="主动指令舱（合并发送回执与行动意图）">指令舱${deckCount ? `<b>${deckCount}</b>` : ''}</button><button class="hq-cheat-toggle ${cheat ? 'is-on' : ''}" type="button" data-action="toggle-cheat" title="切换自由修改模式">${cheat ? '作弊：开' : '作弊：关'}</button><span class="hq-dot"></span><button class="hq-icon-btn" data-action="close" aria-label="关闭">×</button></div>
        </header>
        <nav class="hq-tabs">${UI_TABS.map(([id, label]) => `<button class="${this.tab === id ? 'active' : ''}" data-action="tab" data-tab="${id}">${label}</button>`).join('')}</nav>
        <main class="hq-main">${corruptBanner}${bodyHtml}</main>
        <footer class="hq-footer"><span>${esc(cardName)} · ${esc(this.store.chatId)}</span><span>v0.9.5 · ${esc(sysName)}（全 1–14 节协同）</span></footer>
      </aside>`;
    const nextTabs = drawer.querySelector('.hq-tabs');
    if (nextTabs) nextTabs.scrollLeft = prevTabScroll;
    if (this.modal === 'wizard') drawer.insertAdjacentHTML('beforeend', renderWizard(state, this));
    if (this.modal === 'sync') drawer.insertAdjacentHTML('beforeend', renderSync(state, this.status, this));
    if (this.modal === 'profile') drawer.insertAdjacentHTML('beforeend', renderProfile(state));
    if (this.modal === 'deck') drawer.insertAdjacentHTML('beforeend', renderCommandDeck(this.deck, this));
    if (this.gearDetail) drawer.insertAdjacentHTML('beforeend', renderGearDetail(state, this.gearDetail));
    if (this.editingItem) drawer.insertAdjacentHTML('beforeend', renderItemEditor(state, this));
    this.syncPerspectiveHost();
  }

  onClick(event) {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'open') return this.openDrawer();
    if (action === 'close') return this.closeDrawer();
    if (action === 'tab') { this.tab = target.dataset.tab; this.modal = null; this.gearDetail = null; return this.render(); }
    if (action === 'open-wizard') { this.modal = 'wizard'; return this.render(); }
    if (action === 'close-wizard') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.modal = null; this.render(); } return; }
    if (action === 'open-sync') { this.modal = 'sync'; return this.render(); }
    if (action === 'close-sync') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.modal = null; this.render(); } return; }
    if (action === 'open-profile') { this.modal = 'profile'; return this.render(); }
    if (action === 'close-profile') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.modal = null; this.render(); } return; }
    if (action === 'toggle-section') {
      const secId = target.dataset.section;
      if (!secId) return;
      if (this.collapsedSections.has(secId)) this.collapsedSections.delete(secId);
      else this.collapsedSections.add(secId);
      return this.render();
    }
    if (action === 'toggle-theme') return this.toggleTheme(target.dataset.theme);
    if (action === 'toggle-beast-wife') return this.toggleBeastWife();
    if (action === 'primary-theme') return this.setPrimary(target.dataset.theme ?? '');
    if (action === 'dlc-register') return this.registerDlcTheme(target.dataset.dlc);
    if (action === 'goto-shop') { this.tab = 'shop'; this.modal = null; return this.render(); }
    if (action === 'shop-delete-item') return this.deleteShopItem(target.dataset.id);
    if (action === 'shop-view') { this.shopView = target.dataset.view || 'shop'; this.gearDetail = null; return this.render(); }
    if (action === 'shop-filter') {
      const key = { broad: 'shopCats', body: 'shopBody', genre: 'shopGenres' }[target.dataset.kind];
      if (!key) return;
      const value = target.dataset.value || '';
      if (!value) this[key] = [];
      else {
        const set = new Set(this[key]);
        if (set.has(value)) set.delete(value); else set.add(value);
        this[key] = [...set];
      }
      return this.render();
    }
    if (action === 'bag-filter') { this.bagFilter = target.dataset.filter || '全部'; return this.render(); }
    if (action === 'gear-detail') { this.gearDetail = { slot: target.dataset.slot || '衣饰', name: target.dataset.name || '' }; return this.render(); }
    if (action === 'close-gear') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.gearDetail = null; this.render(); } return; }
    if (action === 'gear-jump-bag') { this.gearDetail = null; this.tab = 'shop'; this.shopView = 'bag'; this.bagFilter = '穿戴中'; return this.render(); }
    if (action === 'edit-item') {
      const name = target.dataset.name || '';
      const item = findBagItem(this.store.state, name);
      if (!item) return;
      this.gearDetail = null;
      this.editingItem = name;
      this.editDesc = item.描述 || item.简介 || '';
      this.editError = '';
      return this.render();
    }
    if (action === 'close-item-edit') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.editingItem = null; this.editError = ''; this.render(); } return; }
    if (action === 'save-item-desc') return this.saveItemDescription();
    if (action === 'gen-tag') {
      const key = { cat: 'genCats', body: 'genBody', genre: 'genGenres' }[target.dataset.kind];
      const tag = target.dataset.value;
      if (!key || !tag) return;
      const set = new Set(this[key]);
      if (set.has(tag)) set.delete(tag); else set.add(tag);
      this[key] = [...set];
      return this.render();
    }
    if (action === 'gen-add-tag') return this.addGenTag();
    if (action === 'gen-run') return this.runItemGeneration();
    if (action === 'buy') return this.buy(target.dataset.id);
    if (action === 'wizard-preset') return this.applyWizardPreset(target.dataset.preset);
    if (action === 'wizard-save') return this.saveWizard(true);
    if (action === 'wizard-fill') return this.saveWizard(false);
    if (action === 'profile-fill') return this.fillTextarea(profileText(this.store.state));
    if (action === 'shop-fill-query') {
      const cmd = buildShopQueryCommand(this.genCount || 2, this.genDesc || '');
      return this.fillTextarea(cmd);
    }
    if (action === 'dice-mode') { this.diceMode = target.dataset.mode || 'self_control'; return this.render(); }
    if (action === 'dice-roll') return this.runDiceRoll();
    if (action === 'dice-push-deck') return this.pushDiceToDeck();
    if (action === 'dice-fill') {
      if (!this.lastDiceRoll?.factLine) return;
      return this.fillTextarea(this.lastDiceRoll.factLine);
    }
    if (action === 'role-stat-delta') return this.adjustRoleHudStat(target.dataset.field, num(target.dataset.delta));
    if (action === 'role-set-posture') return this.setCombatPosture(target.dataset.posture);
    if (action === 'role-set-anchor') return this.setAnchorState(target.dataset.anchor);
    if (action === 'fetish-slice-mode') { this.fetishSliceMode = target.dataset.slice || '日常态'; return this.render(); }
    if (action === 'fetish-push-slice') return this.pushFetishSliceToDeck();
    if (action === 'world-fantasy-mode') return this.setWorldFantasyMode(target.dataset.mode);
    if (action === 'toggle-erotic-lock') return this.toggleEroticLock();
    if (action === 'world-sync-deck') return this.syncWorldParamsToDeck();
    if (action === 'encounter-start-demo') return this.startDemoEncounter();
    if (action === 'encounter-end') return this.endEncounter();
    if (action === 'hypno-toggle-add') { this.addingHypno = !this.addingHypno; return this.render(); }
    if (action === 'hypno-add-save') return this.addHypnosis();
    if (action === 'hypno-edit-toggle') {
      const id = target.dataset.id || '';
      this.editingHypnoId = this.editingHypnoId === id ? null : id;
      this.editHypnoTier = null;
      this.editHypnoStrength = null;
      this.editHypnoMedium = null;
      this.editHypnoTrigger = null;
      this.editHypnoContent = null;
      this.editHypnoRelease = null;
      return this.render();
    }
    if (action === 'hypno-save') return this.saveHypnosis(target.dataset.id);
    if (action === 'hypno-delete') return this.deleteHypnosis(target.dataset.id);
    if (action === 'story-set-stage') return this.setStoryStage(target.dataset.stage);
    if (action === 'story-toggle-lock') return this.toggleStoryLock();
    if (action === 'story-sync-deck') return this.syncStoryEngineToDeck();
    if (action === 'clue-filter') { this.clueFilter = target.dataset.filter || 'all'; return this.render(); }
    if (action === 'clue-toggle-add') { this.addingClue = !this.addingClue; return this.render(); }
    if (action === 'clue-add-save') return this.addClue();
    if (action === 'clue-trigger') return this.triggerClue(target.dataset.id);
    if (action === 'clue-status') return this.cycleClueStatus(target.dataset.id);
    if (action === 'clue-delete') return this.deleteClue(target.dataset.id);
    if (action === 'task-archive-main') return this.archiveMainTask();
    if (action === 'task-archive-side') return this.archiveSideTask(num(target.dataset.idx));
    if (action === 'narrative-person') return this.setNarrativePerson(target.dataset.person);
    if (action === 'narrative-length') return this.setNarrativeLength(target.dataset.preset);
    if (action === 'toggle-dice-check') return this.toggleDiceCheck();
    if (action === 'toggle-action-choices') return this.toggleActionChoices();
    if (action === 'narrative-sync-deck') return this.syncNarrativeToDeck();
    if (action === 'copy-action-regex') return this.copyActionChoiceRegex();
    if (action === 'npc-filter') { this.npcFilter = target.dataset.filter || 'all'; return this.render(); }
    if (action === 'npc-toggle-select') return this.toggleNpcSelect(target.dataset.id);
    if (action === 'npc-expand-toggle') {
      const id = target.dataset.id || '';
      this.expandedNpcId = this.expandedNpcId === id ? null : id;
      return this.render();
    }
    if (action === 'npc-event-toggle') {
      const id = target.dataset.id || '';
      this.addingNpcEventId = this.addingNpcEventId === id ? null : id;
      this.newNpcEventText = '';
      return this.render();
    }
    if (action === 'npc-event-save') return this.addNpcEvent(target.dataset.id);
    if (action === 'sync-run') return this.runSync();
    if (action === 'c1-toggle') {
      const c1 = this.store.state.系统.C1;
      c1.启用 = !c1.启用;
      if (!c1.启用) {
        if (this.c1.timer) clearTimeout(this.c1.timer);
        this.c1.timer = null;
        this.c1.pendingKey = '';
        if (this.c3.timer) clearTimeout(this.c3.timer);
        this.c3.timer = null;
      }
      this.status = { phase: c1.启用 ? 'C1 已启用' : 'C1 已关闭', message: c1.启用 ? '下一条角色回复结束后自动补记。' : '自动补记已暂停；手动补记仍可用。', busy: false };
      this.store.save();
      return;
    }
    if (action === 'c1-auto') {
      const c1 = this.store.state.系统.C1;
      c1.自动 = !c1.自动;
      if (!c1.自动 && this.c1.timer) {
        clearTimeout(this.c1.timer);
        this.c1.timer = null;
        this.c1.pendingKey = '';
      }
      if (!c1.自动 && this.c3.timer) {
        clearTimeout(this.c3.timer);
        this.c3.timer = null;
        this.c3.retryCount = 0;
        this.c3.retryKey = '';
      }
      this.store.save();
      return;
    }
    if (action === 'c1-run') return this.runC1Now();
    if (action === 'c1-undo') {
      const ok = this.store.undo();
      this.status = { phase: ok ? '已撤销上一份快照' : '没有可撤销的快照', message: ok ? '回到上一次补记前的状态。' : '至少先完成一次补记。', busy: false };
      return this.render();
    }
    if (action === 'c3-toggle') {
      const c3 = this.store.state.系统.C3;
      c3.启用 = !c3.启用;
      if (!c3.启用) {
        if (this.c3.timer) clearTimeout(this.c3.timer);
        this.c3.timer = null;
        this.c3Status = '稳定层关闭';
      } else {
        this.c3Status = '护栏待命';
      }
      this.store.save();
      return;
    }
    if (action === 'c3-clear-audit') {
      this.store.state.系统.C3.审计 = [];
      this.c3Status = '审计已清空';
      this.store.save();
      return;
    }
    if (action === 'c2-toggle') {
      const c2 = this.store.state.系统.C2;
      c2.启用 = !c2.启用;
      this.c2Status = c2.启用 ? '已启用 · 尚未读取' : '卡片桥关闭';
      this.store.save();
      return this.render();
    }
    if (action === 'c2-mode') {
      const mode = target.dataset.mode === '可写' ? '可写' : '只读';
      this.store.state.系统.C2.模式 = mode;
      this.c2Status = mode === '可写' ? '已允许写卡 · 仍需手动确认' : '只读镜像';
      this.store.save();
      return this.render();
    }
    if (action === 'c2-read') return this.readCardC2();
    if (action === 'c2-mirror') return this.mirrorCardC2();
    if (action === 'c2-write') return this.writeCardC2();
    if (action === 'c2-undo') return this.undoCardC2();
    if (action === 'toggle-cheat') {
      const next = !Boolean(this.store.state.系统?.作弊模式);
      this.store.state.系统.作弊模式 = next;
      this.store.save();
      this.toast(next ? '已开启自由修改（作弊开关）' : '已关闭自由修改');
      return;
    }
    if (action === 'perspective-reset') {
      this.perspectivePose = null;
      return this.render();
    }
    if (action === 'perspective-fit') {
      this.perspectiveHost?.resetView?.();
      this.toast('透视图已重置并居中视角');
      return;
    }
    if (action === 'perspective-clear-pack') {
      this.perspectiveHost?.clearCustomPack?.();
      this.toast('已恢复内置示例正面模型');
      return this.render();
    }
    if (action === 'body-sens-delta') {
      const body = this.store.state.宿主?.身体;
      if (!body) return;
      this.store.snapshot();
      body.敏感度 = Math.max(0, Math.min(100, num(body.敏感度) + num(target.dataset.delta)));
      this.store.save();
      return;
    }
    if (action === 'body-part-delta') {
      const partName = target.dataset.part;
      const part = this.store.state.宿主?.身体?.部位?.[partName];
      if (!part) return;
      this.store.snapshot();
      part.开发度 = Math.max(0, Math.min(100, num(part.开发度) + num(target.dataset.delta)));
      this.store.save();
      return;
    }
    if (action === 'social-toggle-add') { this.addingNpc = !this.addingNpc; return this.render(); }
    if (action === 'social-add-npc-save') return this.addSocialNpc();
    if (action === 'social-toggle-present') return this.toggleSocialPresent(target.dataset.id);
    if (action === 'social-edit-toggle') {
      const id = target.dataset.id || '';
      this.editingNpcId = this.editingNpcId === id ? null : id;
      this.editNpcRole = null;
      this.editNpcRace = null;
      this.editNpcSecret = null;
      this.editNpcStage = null;
      this.editNpcAppearance = null;
      this.editNpcQuirk = null;
      this.editNpcDesc = null;
      return this.render();
    }
    if (action === 'social-save-npc') return this.saveSocialNpc(target.dataset.id);
    if (action === 'social-stat-delta') return this.adjustSocialStat(target.dataset.id, target.dataset.stat, num(target.dataset.delta));
    if (action === 'social-delete-npc') return this.deleteSocialNpc(target.dataset.id);
    if (action === 'social-risk-delta') {
      const rep = this.store.state.宿主?.社交?.风评;
      if (!rep) return;
      this.store.snapshot();
      rep.掉马风险 = Math.max(0, Math.min(100, num(rep.掉马风险) + num(target.dataset.delta)));
      this.store.save();
      return;
    }
    if (action === 'social-fill-draft') {
      const draft = buildSocialSceneDraft(this.store.state, {
        note: this.socialDraftNote || '',
        selectedIds: [...this.selectedNpcIds],
      });
      return this.fillTextarea(draft);
    }
    if (action === 'fetish-toggle-add') { this.addingFetish = !this.addingFetish; return this.render(); }
    if (action === 'fetish-add-save') return this.addFetish();
    if (action === 'fetish-adjust') return this.adjustFetishExp(target.dataset.id, num(target.dataset.exp));
    if (action === 'fetish-level') return this.adjustFetishLevel(target.dataset.id, num(target.dataset.lv));
    if (action === 'fetish-delete') return this.deleteFetish(target.dataset.id);
    if (action === 'fetish-sync-exp') return this.syncFetishFromSexExp();
    if (action === 'skill-add-open') { this.addingSkill = target.dataset.kind || null; return this.render(); }
    if (action === 'skill-add-cancel') { this.addingSkill = null; return this.render(); }
    if (action === 'skill-add-save') return this.addSkillOrTitle(target.dataset.kind);
    if (action === 'skill-delete') return this.deleteSkillOrTitle(target.dataset.kind, target.dataset.id);
    if (action === 'title-toggle-equip') return this.toggleTitleEquip(target.dataset.id);
    if (action === 'sex-stat-delta') return this.adjustSexStat(target.dataset.id, num(target.dataset.delta));
    if (action === 'sex-stat-toggle-add') { this.addingSexStat = !this.addingSexStat; return this.render(); }
    if (action === 'sex-stat-add-save') return this.addSexStat();
    if (action === 'cum-delta') return this.adjustCumTotal(target.dataset.part, num(target.dataset.delta));
    if (action === 'species-delta') return this.adjustSpeciesCount(target.dataset.group, num(target.dataset.delta));
    if (action === 'sex-history-toggle-add') { this.addingSexHistory = !this.addingSexHistory; return this.render(); }
    if (action === 'sex-history-add-save') return this.addSexHistory();
    if (action === 'sex-history-edit-toggle') return this.toggleEditSexHistory(target.dataset.id);
    if (action === 'sex-history-edit-save') return this.saveSexHistory(target.dataset.id);
    if (action === 'settings-api-mode') return this.setSettingsApiMode(target.dataset.mode);
    if (action === 'settings-save-api') return this.saveSettingsApi();
    if (action === 'settings-test-api') return this.runSettingsApiTest(target.dataset.kind || 'variable');
    if (action === 'toggle-auto-inject') {
      const sys = this.store.state.系统;
      sys.自动注入物品事实 = !Boolean(sys.自动注入物品事实);
      this.store.save();
      this.syncItemPrompt();
      this.toast(sys.自动注入物品事实 ? '已开启物品事实后台注入' : '已关闭后台注入，改为纯指令舱主动发送');
      return;
    }
    if (action === 'export-corrupt-raw') {
      const raw = String(this.store.corruptRaw || '');
      if (raw && navigator?.clipboard?.writeText) navigator.clipboard.writeText(raw).catch(() => {});
      this.toast(`已复制损坏原文（${raw.length} 字符）`);
      return;
    }
    if (action === 'reset-corrupt-store') {
      this.store.resetCorruptToDemo();
      this.toast('已重置为空白初始存档');
      return this.render();
    }
    if (action === 'open-deck') { this.modal = 'deck'; this.deckError = ''; return this.render(); }
    if (action === 'close-deck') { if (event.target === target || target.classList.contains('hq-icon-btn') || target.tagName === 'BUTTON') { this.modal = null; this.editingDeckId = null; this.render(); } return; }
    if (action === 'deck-toggle') { this.deck.toggleSelect(target.dataset.id); return this.render(); }
    if (action === 'deck-move') { this.deck.move(target.dataset.id, num(target.dataset.delta)); return this.render(); }
    if (action === 'deck-delete') { this.deck.remove(target.dataset.id); this.toast('已从指令舱移除该条显示项（已发生的积分账目不受影响）'); return this.render(); }
    if (action === 'deck-edit') {
      const id = target.dataset.id;
      this.editingDeckId = this.editingDeckId === id ? null : id;
      this.editDeckText = this.deck.entries.find((e) => e.id === id)?.text || '';
      return this.render();
    }
    if (action === 'deck-save-edit') {
      this.deck.updateText(target.dataset.id, this.editDeckText);
      this.editingDeckId = null;
      this.editDeckText = '';
      this.toast('已更新指令舱条目展示文本');
      return this.render();
    }
    if (action === 'deck-add-intent') {
      const text = String(this.deckNewIntent || '').trim();
      if (!text) { this.deckError = '请先输入行动意图描述。'; return this.render(); }
      this.deck.enqueueIntent({ module: 'user', title: '玩家行动意图', text });
      this.deckNewIntent = '';
      this.deckError = '';
      this.toast('已加入【指令舱】等待合并发送');
      return this.render();
    }
    if (action === 'deck-stage') {
      const existing = this.host?.getTextarea?.() ?? (document.querySelector('#send_textarea')?.value || '');
      const staged = this.deck.stageToTextarea(existing);
      if (!staged.ok) { this.deckError = staged.message || '无法填入'; return this.render(); }
      this.deckError = '';
      if (this.host?.setTextarea?.(staged.mergedText)) {
        this.toast(`已把 ${staged.selectedCount} 条同步内容附加到输入框（原正文已保留，未发送）`);
      } else {
        this.toast('未检测到酒馆输入框；可复制上方预览文本');
      }
      return this.render();
    }
    if (action === 'deck-confirm-sent') {
      const text = this.host?.getTextarea?.() ?? (document.querySelector('#send_textarea')?.value || '');
      const res = this.deck.confirmSent(text);
      this.toast(`已核对：确认 ${res.matchedCount} 条，未命中回退草稿 ${res.revertedCount} 条`);
      return this.render();
    }
    if (action === 'deck-clear-sent') {
      const n = this.deck.clearSent();
      this.toast(n ? `已清除 ${n} 条已发送记录` : '没有可清除的已发送条目');
      return this.render();
    }
    if (action === 'social-enqueue-deck') {
      const draft = buildSocialSceneDraft(this.store.state, {
        note: this.socialDraftNote || '',
        selectedIds: [...this.selectedNpcIds],
      });
      this.deck.enqueueFact({ module: 'social', title: '社交在场与出场同步', text: draft, dedupeKey: 'social-scene-draft' });
      this.toast('场景出场同步草稿已加入【指令舱】');
      return this.render();
    }
    if (action === 'item-enqueue-deck') return this.saveItemDescription({ enqueueDeck: true });
    if (action === 'mig-read-mvu') return this.readMvuForMigration();
    if (action === 'mig-load-demo') {
      this.migrationInput = JSON.stringify({
        stat_data: {
          宿主: {
            姓名: '林晚（旧档导入）',
            性别: '女',
            年龄: 27,
            身份: '广告公司文案',
            等级: 4,
            身体: { 敏感度: 68, 身体数据: { 身高: '168cm', 体重: '52~54kg', 罩杯: 'E' }, 子宫: { 开发度: 48, 阶段: '虫卵期' }, 体液: { 子宫: { 当前: 420, 上限: 550 } } },
            关系: { 人物列表: [{ 人物: '周屿', 身份: '部门主管', 好感: 75, 在场: true }], 风评: { 在校: '优等校友', 网络: '地下直播黑桃Q' }, 性癖标签: ['视线羞辱'] },
          },
          系统: { 积分: 1560, C1: { 启用: true } },
          世界: { 地点: '临湾CBD', 时间: '23:10' },
        },
      }, null, 2);
      this.previewMigrationUI();
      return;
    }
    if (action === 'mig-preview') return this.previewMigrationUI();
    if (action === 'mig-commit') return this.commitMigrationUI();
    if (action === 'mig-rollback') return this.rollbackMigrationUI();
    if (action === 'candidate-approve') return this.approveCandidate(num(target.dataset.idx));
    if (action === 'candidate-dismiss') return this.dismissCandidate(num(target.dataset.idx));
    if (action === 'projection') {
      const mode = target.dataset.mode;
      if (!mode) return;
      this.store.snapshot();
      this.store.state.系统.投影模式 = normalizeTerminalMode(mode);
      this.store.save();
      this.syncWorldParamsToDeck({ silent: true });
      this.toast(`终端形态已设为：${this.store.state.系统.投影模式}`);
      return;
    }
  }

  onChange(event) {
    const action = event.target.dataset?.action;
    if (action === 'world-erotic-slider') {
      const val = Math.max(0, Math.min(100, Math.round(Number(event.target.value) || 0)));
      this.store.snapshot();
      this.store.state.世界.色情值 = val;
      this.store.save();
      this.syncWorldParamsToDeck({ silent: true });
      return;
    }
    if (action === 'perspective-t' || action === 'perspective-hyper-t' || action === 'perspective-gate') {
      const snap = derivePerspectiveSnapshot(this.store.state, this.perspectivePose);
      const val = Math.max(0, Math.min(1, Number(event.target.value) || 0));
      this.perspectivePose = {
        t: action === 'perspective-t' ? val : snap.t,
        hyperT: action === 'perspective-hyper-t' ? val : (snap.hyperT || 0),
        gateOpen: action === 'perspective-gate' ? val : snap.gateOpen,
      };
      this.render();
      return;
    }
    if (action === 'perspective-toggle-liquid') {
      this.perspectiveView = { ...(this.perspectiveView || {}), showLiquid: Boolean(event.target.checked) };
      this.updatePerspectiveSlotLive();
      if (!this.perspectiveHost?.getStatus?.().mounted) this.render();
      return;
    }
    if (action === 'perspective-load-pack') {
      void this.loadPerspectivePackFile(event.target);
      return;
    }
    const wfield = event.target.dataset?.wfield;
    if (wfield) {
      this.wizardDraft ||= {};
      this.wizardDraft[wfield] = event.target.type === 'checkbox' ? Boolean(event.target.checked) : event.target.value;
      return;
    }
    const field = event.target.dataset?.field;
    if (field === 'npc-new-imp') this.newNpcImp = event.target.value;
    if (field === 'npc-new-present') this.newNpcPresent = event.target.value === '1';
    if (field === 'fetish-preset') {
      const preset = PRESET_FETISH_CATALOG.find((p) => p.id === event.target.value);
      this.newFetishPresetId = event.target.value;
      if (preset) {
        this.newFetishName = preset.名称;
        this.newFetishCat = preset.类别;
        this.newFetishDesc = preset.描述;
        this.newFetishLinks = [...preset.关联行为];
      }
      return this.render();
    }
    if (field === 'dice-dc') this.diceDc = Number(event.target.value) || 13;
    if (field === 'dice-threat') this.diceThreat = Number(event.target.value) || 1;
    if (field === 'hypno-new-tier') this.newHypnoTier = event.target.value;
    if (field === 'hypno-edit-tier') this.editHypnoTier = event.target.value;
    if (field === 'story-next-stage') {
      this.store.snapshot();
      this.store.state.世界.剧情引擎 ||= {};
      this.store.state.世界.剧情引擎.下一阶段预设 = event.target.value;
      this.store.save();
      this.syncStoryEngineToDeck({ silent: true });
      return;
    }
    if (field === 'api-var-presetMode') { this.api_var_presetMode = event.target.value; this.render(); return; }
    if (field === 'api-gen-presetMode') { this.api_gen_presetMode = event.target.value; this.render(); return; }
    const target = event.target.closest('[data-action="projection"]');
    if (target) {
      const mode = target.value;
      if (mode) {
        this.store.state.系统.投影模式 = mode;
        this.store.save();
      }
    }
    const cooldown = event.target.closest('[data-action="c1-cooldown"]');
    if (cooldown) {
      const value = Math.min(30, Math.max(1, Number(cooldown.value) || 4));
      this.store.state.系统.C1.冷却秒 = value;
      this.store.save();
    }
    const budget = event.target.closest('[data-action="c3-budget"]');
    if (budget) {
      const value = Math.min(200, Math.max(5, Number(budget.value) || 40));
      this.store.state.系统.C3.每日上限 = value;
      this.store.save();
    }
  }

  onInput(event) {
    const action = event.target.dataset?.action;
    if (action === 'world-erotic-slider') {
      const val = Math.max(0, Math.min(100, Math.round(Number(event.target.value) || 0)));
      this.store.state.世界.色情值 = val;
      const badge = this.root?.querySelector('[data-role="world-erotic-val"]');
      if (badge) badge.textContent = String(val);
      return;
    }
    if (action === 'perspective-t' || action === 'perspective-hyper-t' || action === 'perspective-gate') {
      const snap = derivePerspectiveSnapshot(this.store.state, this.perspectivePose);
      const val = Math.max(0, Math.min(1, Number(event.target.value) || 0));
      this.perspectivePose = {
        t: action === 'perspective-t' ? val : snap.t,
        hyperT: action === 'perspective-hyper-t' ? val : (snap.hyperT || 0),
        gateOpen: action === 'perspective-gate' ? val : snap.gateOpen,
      };
      this.updatePerspectiveSlotLive();
      return;
    }
    const wfield = event.target.dataset?.wfield;
    if (wfield) {
      this.wizardDraft ||= {};
      this.wizardDraft[wfield] = event.target.type === 'checkbox' ? Boolean(event.target.checked) : event.target.value;
      return;
    }
    const field = event.target.dataset.field;
    if (!field) return;
    if (field === 'gen-desc') this.genDesc = event.target.value;
    if (field === 'gen-custom') this.genCustom = event.target.value;
    if (field === 'gen-count') this.genCount = Math.min(10, Math.max(1, Number(event.target.value) || 1));
    if (field === 'gen-words') this.genWords = Math.min(3000, Math.max(100, Number(event.target.value) || 600));
    if (field === 'item-desc') this.editDesc = event.target.value;
    if (field === 'npc-new-name') this.newNpcName = event.target.value;
    if (field === 'npc-new-role') this.newNpcRole = event.target.value;
    if (field === 'npc-new-race') this.newNpcRace = event.target.value;
    if (field === 'npc-new-secret') this.newNpcSecret = event.target.value;
    if (field === 'npc-new-stage') this.newNpcStage = event.target.value;
    if (field === 'npc-new-appearance') this.newNpcAppearance = event.target.value;
    if (field === 'npc-new-quirk') this.newNpcQuirk = event.target.value;
    if (field === 'npc-new-desc') this.newNpcDesc = event.target.value;
    if (field === 'npc-edit-role') this.editNpcRole = event.target.value;
    if (field === 'npc-edit-race') this.editNpcRace = event.target.value;
    if (field === 'npc-edit-secret') this.editNpcSecret = event.target.value;
    if (field === 'npc-edit-stage') this.editNpcStage = event.target.value;
    if (field === 'npc-edit-appearance') this.editNpcAppearance = event.target.value;
    if (field === 'npc-edit-quirk') this.editNpcQuirk = event.target.value;
    if (field === 'npc-edit-desc') this.editNpcDesc = event.target.value;
    if (field === 'npc-search') { this.npcSearch = event.target.value; return this.render(); }
    if (field === 'npc-event-text') this.newNpcEventText = event.target.value;
    if (field === 'dice-pressure') this.dicePressure = Math.max(1, Math.min(5, Number(event.target.value) || 1));
    if (field === 'dice-fetish-lv') this.diceFetishLv = Math.max(0, Math.min(5, Number(event.target.value) || 0));
    if (field === 'dice-target') this.diceTarget = event.target.value;
    if (field === 'dice-note') this.diceNote = event.target.value;
    if (field === 'hypno-new-name') this.newHypnoName = event.target.value;
    if (field === 'hypno-new-medium') this.newHypnoMedium = event.target.value;
    if (field === 'hypno-new-trigger') this.newHypnoTrigger = event.target.value;
    if (field === 'hypno-new-strength') this.newHypnoStrength = Math.max(0, Math.min(100, Number(event.target.value) || 0));
    if (field === 'hypno-new-duration') this.newHypnoDuration = event.target.value;
    if (field === 'hypno-new-content') this.newHypnoContent = event.target.value;
    if (field === 'hypno-new-release') this.newHypnoRelease = event.target.value;
    if (field === 'hypno-edit-strength') this.editHypnoStrength = Math.max(0, Math.min(100, Number(event.target.value) || 0));
    if (field === 'hypno-edit-medium') this.editHypnoMedium = event.target.value;
    if (field === 'hypno-edit-trigger') this.editHypnoTrigger = event.target.value;
    if (field === 'hypno-edit-content') this.editHypnoContent = event.target.value;
    if (field === 'hypno-edit-release') this.editHypnoRelease = event.target.value;
    if (field === 'clue-new-title') this.newClueTitle = event.target.value;
    if (field === 'clue-new-source') this.newClueSource = event.target.value;
    if (field === 'clue-new-loc') this.newClueLoc = event.target.value;
    if (field === 'clue-new-theme') this.newClueTheme = event.target.value;
    if (field === 'clue-new-summary') this.newClueSummary = event.target.value;
    if (field === 'story-note') {
      this.store.state.世界.剧情引擎 ||= {};
      this.store.state.世界.剧情引擎.节奏备注 = event.target.value;
      this.store.save();
    }
    if (field === 'fetish-new-name') this.newFetishName = event.target.value;
    if (field === 'fetish-new-cat') this.newFetishCat = event.target.value;
    if (field === 'fetish-new-desc') this.newFetishDesc = event.target.value;
    if (field === 'fetish-new-awake') this.newFetishAwake = event.target.value;
    if (field === 'terminal-custom-desc') {
      this.store.state.系统.投影自定义描述 = event.target.value;
      this.store.save();
    }
    if (field === 'skill-new-name') this.newSkillName = event.target.value;
    if (field === 'skill-new-level') this.newSkillLevel = event.target.value;
    if (field === 'skill-new-desc') this.newSkillDesc = event.target.value;
    if (field === 'sex-stat-name') this.newSexStatName = event.target.value;
    if (field === 'sex-stat-group') this.newSexStatGroup = event.target.value;
    if (field === 'sex-history-name') this.newSexHistoryName = event.target.value;
    if (field === 'sh-first-target') this.editShFirstTarget = event.target.value;
    if (field === 'sh-first-loc') this.editShFirstLoc = event.target.value;
    if (field === 'sh-first-part') this.editShFirstPart = event.target.value;
    if (field === 'sh-first-desc') this.editShFirstDesc = event.target.value;
    if (field === 'sh-last-target') this.editShLastTarget = event.target.value;
    if (field === 'sh-last-loc') this.editShLastLoc = event.target.value;
    if (field === 'sh-last-part') this.editShLastPart = event.target.value;
    if (field === 'sh-last-desc') this.editShLastDesc = event.target.value;
    if (field === 'api-var-url') this.api_var_url = event.target.value;
    if (field === 'api-var-model') this.api_var_model = event.target.value;
    if (field === 'api-var-key') this.api_var_key = event.target.value;
    if (field === 'api-var-presetName') this.api_var_presetName = event.target.value;
    if (field === 'api-gen-url') this.api_gen_url = event.target.value;
    if (field === 'api-gen-model') this.api_gen_model = event.target.value;
    if (field === 'api-gen-key') this.api_gen_key = event.target.value;
    if (field === 'api-gen-presetName') this.api_gen_presetName = event.target.value;
    if (field === 'deck-new-intent') this.deckNewIntent = event.target.value;
    if (field === 'deck-edit-text') this.editDeckText = event.target.value;
    if (field === 'mig-json') this.migrationInput = event.target.value;
    if (field === 'deck-budget') {
      const next = Math.max(400, Math.min(MAX_DECK_BUDGET, Math.round(Number(event.target.value) || DEFAULT_DECK_BUDGET)));
      this.deckBudgetInput = event.target.value;
      this.deck.setBudget(next);
    }
  }

  _perspectiveSnapV1() {
    return buildPerspectiveSnapshotV1(this.store.state, {
      chatId: this.store?.chatId || 'preview',
      revision: Math.max(1, this.store?.revision || 1),
      revisionOrigin: 'store',
      capturedAt: '1970-01-01T00:00:00.000Z',
    });
  }

  _perspectiveViewPayload() {
    const pose = this.perspectivePose || {};
    return {
      ...(Number.isFinite(Number(pose.t)) ? { t: Number(pose.t) } : {}),
      ...(Number.isFinite(Number(pose.hyperT)) ? { hyperT: Number(pose.hyperT) } : {}),
      ...(Number.isFinite(Number(pose.gateOpen)) ? { gateOpen: Number(pose.gateOpen) } : {}),
      showLiquid: this.perspectiveView?.showLiquid !== false,
    };
  }

  syncPerspectiveHost() {
    if (!this.root || !this.perspectiveHost) return;
    if (!this.open || this.tab !== 'perspective') {
      this.perspectiveHost.pause();
      return;
    }
    const slot = this.root.querySelector('[data-slot="astra-perspective-canvas"]');
    if (!slot) {
      this.perspectiveHost.pause();
      return;
    }
    const snapV1 = this._perspectiveSnapV1();
    const status = this.perspectiveHost.attach(slot, snapV1, this._perspectiveViewPayload());
    const badge = this.root.querySelector('[data-role="astra-runtime-badge"]');
    const meta = this.root.querySelector('[data-role="astra-runtime-meta"]');
    if (badge) {
      const snap = derivePerspectiveSnapshot(this.store.state, this.perspectivePose);
      const backendLabel = status.backend === 'webgl'
        ? 'WebGL 运行中'
        : (status.backend === 'canvas2d' ? '2D 画布兼容模式' : '静态 SVG 降级兜底');
      badge.innerHTML = `${pill(backendLabel, status.backend === 'webgl' ? 'ok' : (status.backend === 'canvas2d' ? 'rose' : 'muted'))}${pill(`阶段 · ${snap.stage}`, 'rose')}${pill(snap.isOverride ? '手动滑条试看' : '自动跟随子宫数据', snap.isOverride ? 'ok' : 'muted')}`;
    }
    if (meta) {
      const src = status.packSource === 'custom'
        ? `自定义：${status.customFileName || status.projectName}`
        : (status.isDefaultDemo ? `内置正面底模：${status.projectName}` : `打包资产：${status.projectName}`);
      meta.textContent = `${src}${status.triangleCount ? ` · ${status.vertexCount} 点 / ${status.triangleCount} 三角` : ''}${status.degradedReason ? ` · 降级：${status.degradedReason}` : ''}${status.lastError ? ` · 错误：${status.lastError}` : ''}`;
    }
  }

  async loadPerspectivePackFile(inputEl) {
    const file = inputEl?.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = this.perspectiveHost?.loadCustomPack(parsed, file.name);
      if (!res?.ok) {
        this.toast(`资产包校验失败：${res?.error || '格式无效'}`);
        this.render();
        return;
      }
      this.toast(`已载入 Astra 资产包：${file.name}`);
      this.render();
    } catch (error) {
      this.toast(`读取资产包失败：${error?.message || 'JSON 解析错误'}`);
    } finally {
      if (inputEl) inputEl.value = '';
    }
  }

  updatePerspectiveSlotLive() {
    if (!this.root) return;
    const snap = derivePerspectiveSnapshot(this.store.state, this.perspectivePose);
    const tValEl = this.root.querySelector('[data-role="perspective-val-t"]');
    const hyperValEl = this.root.querySelector('[data-role="perspective-val-hyper-t"]');
    const gateValEl = this.root.querySelector('[data-role="perspective-val-gate"]');
    if (tValEl) tValEl.textContent = snap.t.toFixed(2);
    if (hyperValEl) hyperValEl.textContent = (snap.hyperT || 0).toFixed(2);
    if (gateValEl) gateValEl.textContent = snap.gateOpen.toFixed(2);

    const resetBtn = this.root.querySelector('[data-action="perspective-reset"]');
    if (resetBtn) resetBtn.disabled = !snap.isOverride;

    const snapV1 = this._perspectiveSnapV1();
    if (this.perspectiveHost?.updatePose(snapV1, this._perspectiveViewPayload())) {
      return;
    }

    const canvas = this.root.querySelector('[data-slot="astra-perspective-canvas"]');
    if (canvas) {
      const spread = 24 + snap.t * 36 + (snap.hyperT || 0) * 24;
      const canalHalf = 4 + snap.gateOpen * 16;
      const fillY = 128 - snap.t * 62;
      const showLiquid = this.perspectiveView?.showLiquid !== false;
      canvas.innerHTML = `<svg viewBox="0 0 220 170" width="100%" height="170" aria-label="透视图占位示意"><defs><clipPath id="hq-slot-cavity"><path d="M ${110 - spread} 46 Q 110 24 ${110 + spread} 46 Q ${116 + spread * 0.7} 98 ${110 + canalHalf} 128 L ${110 - canalHalf} 128 Q ${104 - spread * 0.7} 98 ${110 - spread} 46 Z"/></clipPath></defs><rect x="6" y="6" width="208" height="158" rx="10" fill="#09080c" stroke="rgba(201,162,39,.18)" stroke-dasharray="4 3"/><path d="M ${110 - spread - 12} 42 Q 110 12 ${110 + spread + 12} 42 Q ${126 + spread * 0.7} 102 ${110 + canalHalf + 10} 148 L ${110 - canalHalf - 10} 148 Q ${94 - spread * 0.7} 102 ${110 - spread - 12} 42 Z" fill="rgba(217,138,164,.14)" stroke="rgba(217,138,164,.55)" stroke-width="1.6"/>${showLiquid ? `<g clip-path="url(#hq-slot-cavity)"><rect x="30" y="${fillY.toFixed(1)}" width="160" height="110" fill="${esc(snap.fillColor)}" fill-opacity="0.58"/></g>` : ''}<path d="M ${110 - spread} 46 Q 110 24 ${110 + spread} 46 Q ${116 + spread * 0.7} 98 ${110 + canalHalf} 128 M ${110 - canalHalf} 128 Q ${104 - spread * 0.7} 98 ${110 - spread} 46" fill="none" stroke="#f0d5c8" stroke-width="1.4" stroke-dasharray="3 2"/><line x1="${110 - canalHalf}" y1="128" x2="${110 + canalHalf}" y2="128" stroke="#ffe3a6" stroke-width="2" stroke-dasharray="3 2"/><text x="14" y="22" fill="#9f917c" font-size="8">ASTRA RUNTIME FALLBACK (SVG)</text><text x="14" y="156" fill="#d9b86a" font-size="8">t=${snap.t.toFixed(2)} · hyper=${(snap.hyperT || 0).toFixed(2)} · gate=${snap.gateOpen.toFixed(2)}</text></svg>`;
    }
  }

  toggleSocialPresent(id) {
    const list = this.store.state.宿主?.社交?.人物列表;
    const person = arr(list).find((p, idx) => (p.id || `npc-${idx}`) === id);
    if (!person) return;
    this.store.snapshot();
    person.在场 = !person.在场;
    this.socialDraftNote = `已将「${person.人物}」设为${person.在场 ? '当前在场' : '暂未到场'}。`;
    this.store.save();
    this.toast(this.socialDraftNote);
  }

  addSocialNpc() {
    const name = String(this.newNpcName || '').trim();
    if (!name) { this.toast('请先填写人物姓名'); return; }
    this.store.snapshot();
    const social = (this.store.state.宿主.社交 ||= { 人物列表: [] });
    social.人物列表 ||= [];
    social.人物列表.push({
      id: `npc-${Date.now().toString(36)}`,
      人物: name,
      身份: String(this.newNpcRole || '重要角色').trim(),
      种族: String(this.newNpcRace || '人类').trim() || '人类',
      里身份: String(this.newNpcSecret || '').trim(),
      外貌: String(this.newNpcAppearance || '').trim(),
      性格口癖: String(this.newNpcQuirk || '').trim(),
      关系阶段: String(this.newNpcStage || '初识').trim() || '初识',
      重要度: ['核心', '重要', '阶段'].includes(this.newNpcImp) ? this.newNpcImp : '重要',
      在场: Boolean(this.newNpcPresent),
      锁定: true,
      好感: 50,
      支配: 20,
      疑虑: 10,
      描述: String(this.newNpcDesc || '用户手动录入的重要人物。').trim(),
      关键事件: [],
    });
    this.addingNpc = false;
    this.newNpcName = '';
    this.newNpcRole = '';
    this.newNpcRace = '人类';
    this.newNpcSecret = '';
    this.newNpcStage = '初识';
    this.newNpcAppearance = '';
    this.newNpcQuirk = '';
    this.newNpcDesc = '';
    this.socialDraftNote = `新增重要人物「${name}」已写入。`;
    this.store.save();
    this.toast(`已添加人物档案：${name}`);
  }

  saveSocialNpc(id) {
    const list = this.store.state.宿主?.社交?.人物列表;
    const person = arr(list).find((p, idx) => (p.id || `npc-${idx}`) === id);
    if (!person) return;
    this.store.snapshot();
    if (this.editNpcRole !== null) person.身份 = String(this.editNpcRole).trim();
    if (this.editNpcRace !== null) person.种族 = String(this.editNpcRace).trim() || '人类';
    if (this.editNpcSecret !== null) person.里身份 = String(this.editNpcSecret).trim();
    if (this.editNpcStage !== null) person.关系阶段 = String(this.editNpcStage).trim();
    if (this.editNpcAppearance !== null) person.外貌 = String(this.editNpcAppearance).trim();
    if (this.editNpcQuirk !== null) person.性格口癖 = String(this.editNpcQuirk).trim();
    if (this.editNpcDesc !== null) person.描述 = String(this.editNpcDesc).trim();
    person.锁定 = true;
    this.editingNpcId = null;
    this.editNpcRole = null;
    this.editNpcRace = null;
    this.editNpcSecret = null;
    this.editNpcStage = null;
    this.editNpcAppearance = null;
    this.editNpcQuirk = null;
    this.editNpcDesc = null;
    this.socialDraftNote = `已更新「${person.人物}」的档案并锁定，建议填入聊天框同步。`;
    this.store.save();
    this.toast(`已保存「${person.人物}」档案`);
  }

  toggleNpcSelect(id) {
    if (!id) return;
    if (this.selectedNpcIds.has(id)) this.selectedNpcIds.delete(id);
    else this.selectedNpcIds.add(id);
    this.render();
  }

  addNpcEvent(id) {
    const text = String(this.newNpcEventText || '').trim();
    if (!text) { this.toast('请先填写事件简述'); return; }
    const list = this.store.state.宿主?.社交?.人物列表;
    const person = arr(list).find((p, idx) => (p.id || `npc-${idx}`) === id);
    if (!person) return;
    this.store.snapshot();
    person.关键事件 = Array.isArray(person.关键事件) ? person.关键事件 : [];
    const stamp = new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
    person.关键事件.push({ 时间: stamp, 事件: text, 影响: '手动记档' });
    this.addingNpcEventId = null;
    this.newNpcEventText = '';
    this.store.save();
    this.toast(`已为「${person.人物}」追加关键事件`);
  }

  adjustSocialStat(id, statKey, delta) {
    const list = this.store.state.宿主?.社交?.人物列表;
    const person = arr(list).find((p, idx) => (p.id || `npc-${idx}`) === id);
    if (!person || !['好感', '支配', '疑虑'].includes(statKey)) return;
    this.store.snapshot();
    const min = statKey === '疑虑' ? 0 : -100;
    person[statKey] = Math.max(min, Math.min(100, num(person[statKey]) + delta));
    person.锁定 = true;
    this.store.save();
  }

  deleteSocialNpc(id) {
    const list = this.store.state.宿主?.社交?.人物列表;
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((p, i) => (p.id || `npc-${i}`) === id);
    if (idx < 0) return;
    this.store.snapshot();
    const [removed] = list.splice(idx, 1);
    this.socialDraftNote = `已从重要人物列表移除「${removed?.人物 || id}」。`;
    this.store.save();
    this.toast(`已删除 ${removed?.人物 || '人物'}`);
  }

  addFetish() {
    const name = String(this.newFetishName || '').trim();
    if (!name) { this.toast('请填写性癖名称'); return; }
    this.store.snapshot();
    const root = (this.store.state.宿主.性癖 ||= { 列表: [] });
    root.列表 ||= [];
    root.列表.push({
      id: `fetish-${Date.now().toString(36)}`,
      名称: name,
      类别: String(this.newFetishCat || '综合').trim(),
      等级: 0,
      经验: 0,
      关联行为: Array.isArray(this.newFetishLinks) ? [...this.newFetishLinks] : [],
      描述: String(this.newFetishDesc || '用户手动新增的性癖条目。').trim(),
      觉醒癖好: String(this.newFetishAwake || '').trim(),
      三态切片: { 日常态: '', 执勤战斗态: '', 亲密态: '' },
    });
    this.addingFetish = false;
    this.newFetishPresetId = '';
    this.newFetishName = '';
    this.newFetishDesc = '';
    this.newFetishAwake = '';
    this.newFetishLinks = [];
    this.store.save();
    this.toast(`已新增性癖：${name}`);
  }

  adjustFetishExp(id, expDelta) {
    const list = this.store.state.宿主?.性癖?.列表;
    const item = arr(list).find((f, i) => (f.id || `fetish-${i}`) === id);
    if (!item) return;
    this.store.snapshot();
    item.经验 = Math.max(0, num(item.经验) + expDelta);
    item.等级 = computeFetishLevel(item.经验, HQ_FETISH_THRESHOLDS).level;
    this.store.save();
  }

  adjustFetishLevel(id, lvDelta) {
    const list = this.store.state.宿主?.性癖?.列表;
    const item = arr(list).find((f, i) => (f.id || `fetish-${i}`) === id);
    if (!item) return;
    this.store.snapshot();
    const nextLv = Math.max(0, Math.min(5, num(item.等级) + lvDelta));
    item.等级 = nextLv;
    item.经验 = HQ_FETISH_THRESHOLDS[nextLv] ?? 0;
    this.store.save();
  }

  deleteFetish(id) {
    const list = this.store.state.宿主?.性癖?.列表;
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((f, i) => (f.id || `fetish-${i}`) === id);
    if (idx < 0) return;
    this.store.snapshot();
    list.splice(idx, 1);
    this.store.save();
  }

  syncFetishFromSexExp() {
    const root = this.store.state.宿主?.性癖;
    if (!root) return;
    this.store.snapshot();
    root.列表 = deriveFetishFromExperience(root.列表, this.store.state.宿主?.性经验).map((x) => {
      const copy = { ...x };
      delete copy._lvInfo;
      delete copy._derivedFromBehavior;
      return copy;
    });
    this.store.save();
    this.toast('已按当前性经验行为次数完成 ERA 经验与等级重算');
  }

  addSkillOrTitle(kind) {
    const name = String(this.newSkillName || '').trim();
    if (!name) { this.toast('请先填写名称'); return; }
    this.store.snapshot();
    const box = (this.store.state.宿主.技能与称号 ||= { 常规技能: [], 色情技能: [], 称号成就: [] });
    if (kind === 'title') {
      box.称号成就 ||= [];
      box.称号成就.push({
        id: `title-${Date.now().toString(36)}`,
        名称: name,
        品质: '特殊',
        佩戴: false,
        来源: '用户手动授予',
        效果: String(this.newSkillDesc || '自定义称号被动效果。').trim(),
      });
    } else if (kind === 'erotic') {
      box.色情技能 ||= [];
      box.色情技能.push({
        id: `esk-${Date.now().toString(36)}`,
        名称: name,
        等级: String(this.newSkillLevel || 'Lv.1 生涩').trim(),
        关联: '手动录入',
        描述: String(this.newSkillDesc || '').trim(),
      });
    } else {
      box.常规技能 ||= [];
      box.常规技能.push({
        id: `sk-${Date.now().toString(36)}`,
        名称: name,
        等级: String(this.newSkillLevel || 'Lv.1 初窥').trim(),
        类别: '通用',
        描述: String(this.newSkillDesc || '').trim(),
      });
    }
    this.addingSkill = null;
    this.newSkillName = '';
    this.newSkillDesc = '';
    this.store.save();
    this.toast(`已新增：${name}`);
  }

  deleteSkillOrTitle(kind, id) {
    const box = this.store.state.宿主?.技能与称号;
    if (!box) return;
    const key = kind === 'title' ? '称号成就' : (kind === 'erotic' ? '色情技能' : '常规技能');
    const list = box[key];
    if (!Array.isArray(list)) return;
    const prefix = kind === 'title' ? 'title' : (kind === 'erotic' ? 'erotic' : 'regular');
    const idx = list.findIndex((item, i) => (item.id || `${prefix}-${i}`) === id);
    if (idx < 0) return;
    this.store.snapshot();
    list.splice(idx, 1);
    this.store.save();
  }

  toggleTitleEquip(id) {
    const list = this.store.state.宿主?.技能与称号?.称号成就;
    const item = arr(list).find((t, i) => (t.id || `title-${i}`) === id);
    if (!item) return;
    this.store.snapshot();
    item.佩戴 = !item.佩戴;
    this.store.save();
    this.toast(item.佩戴 ? `已佩戴称号：${item.名称}` : `已卸下称号：${item.名称}`);
  }

  addGenTag() {
    const tag = normalizeCategory(String(this.genCustom || '').trim());
    if (!tag || tag === '未分类') return;
    const shop = this.store.state.系统.商店;
    shop.分类标签 ||= [];
    if (!shop.分类标签.includes(tag)) shop.分类标签.push(tag);
    this.genCats = [...new Set([...this.genCats, tag])];
    this.genCustom = '';
    this.store.save();
    this.render();
  }

  toggleTheme(id) {
    if (!id) return;
    const meta = this.store.state.系统.主题线[id];
    if (!meta) return;
    const active = meta.状态 === '激活';
    meta.状态 = active ? '暂停' : '激活';
    const set = new Set(this.store.state.系统.激活主题线 || []);
    if (active) set.delete(id);
    else set.add(id);
    this.store.state.系统.激活主题线 = [...set];
    this.store.save();
  }

  toggleBeastWife() {
    const bwIds = Object.keys(this.store.state.系统.主题线 || {}).filter((id) => ['dog_wife', 'horse_wife', 'dragon_wife', 'pig_wife'].includes(id) || this.store.state.系统.主题线[id]?.分组 === '兽妻线');
    const targetIds = bwIds.length ? bwIds : ['dog_wife', 'horse_wife'];
    const isAnyActive = targetIds.some((bid) => this.store.state.系统.主题线?.[bid]?.状态 === '激活');
    const nextState = isAnyActive ? '暂停' : '激活';
    const set = new Set(this.store.state.系统.激活主题线 || []);
    for (const bid of targetIds) {
      const m = this.store.state.系统.主题线?.[bid];
      if (m) m.状态 = nextState;
      if (nextState === '激活') set.add(bid);
      else set.delete(bid);
    }
    this.store.state.系统.激活主题线 = [...set];
    this.store.save();
    this.toast(nextState === '激活' ? '已激活兽妻线各分支' : '已暂停兽妻线各分支');
  }

  registerDlcTheme(dlcId) {
    const def = DLC_THEME_CATALOG[dlcId];
    if (!def) return;
    this.store.snapshot();
    this.store.state.系统.主题线 ||= {};
    this.store.state.系统.主题进度 ||= {};
    this.store.state.系统.主题线[def.id] = {
      名称: def.名称,
      图标: def.图标,
      分组: def.分组,
      状态: '激活',
      阶段: def.stage || 'Lv.0 初始',
      称号: '已解锁路线',
      主进度标签: def.主进度标签 || '进度',
      主进度: 0,
      阶段定性: '已动态注册进沙盒终端，等待事件推进。',
      简介: def.简介,
    };
    this.store.state.系统.主题进度[def.id] = { 主进度: 0 };
    const set = new Set(this.store.state.系统.激活主题线 || []);
    set.add(def.id);
    this.store.state.系统.激活主题线 = [...set];
    this.store.save();
    this.toast(`已动态注册并激活路线：${def.名称}`);
  }

  deleteShopItem(id) {
    const shelf = this.store.state.系统?.商店?.货架;
    if (!Array.isArray(shelf)) return;
    const idx = shelf.findIndex((x) => (x.编号 || x.名称) === id);
    if (idx < 0) return;
    const [removed] = shelf.splice(idx, 1);
    this.store.snapshot();
    this.store.save();
    this.toast(`已从货架移除「${removed?.名称 || id}」`);
  }

  adjustSexStat(id, delta) {
    const exp = this.store.state.宿主?.性经验;
    if (!exp) return;
    exp.统计项 ||= [];
    const target = exp.统计项.find((x) => (x.id || x.名称) === id);
    if (!target) return;
    this.store.snapshot();
    target.次数 = Math.max(0, num(target.次数) + delta);
    if (Object.prototype.hasOwnProperty.call(exp, target.名称)) exp[target.名称] = target.次数;
    this.store.save();
  }

  addSexStat() {
    const name = String(this.newSexStatName || '').trim();
    if (!name) { this.toast('请先填写统计项名称'); return; }
    const exp = (this.store.state.宿主.性经验 ||= {});
    exp.统计项 ||= [];
    this.store.snapshot();
    exp.统计项.push({
      id: `stat-${Date.now().toString(36)}`,
      名称: name,
      次数: 0,
      单位: '次',
      说明: String(this.newSexStatGroup || '').trim(),
    });
    this.addingSexStat = false;
    this.newSexStatName = '';
    this.newSexStatGroup = '';
    this.store.save();
    this.toast(`已新增统计种类：${name}`);
  }

  adjustCumTotal(part, delta) {
    const exp = this.store.state.宿主?.性经验;
    if (!exp) return;
    this.store.snapshot();
    if (!Array.isArray(exp.体内精液累计)) {
      exp.体内精液累计 = Object.entries(exp.体内精液 || {}).map(([k, v], idx) => ({
        id: `cum-auto-${idx}`,
        部位: k,
        总量ml: Math.max(0, num(v)),
        物种来源: listOf(exp.精液来源?.[k]),
      }));
    }
    let row = exp.体内精液累计.find((x) => x.部位 === part);
    if (!row) {
      row = { id: `cum-${Date.now().toString(36)}`, 部位: part, 总量ml: 0, 物种来源: [] };
      exp.体内精液累计.push(row);
    }
    row.总量ml = Math.max(0, num(row.总量ml) + delta);
    this.store.save();
  }

  adjustSpeciesCount(group, delta) {
    const exp = this.store.state.宿主?.性经验;
    if (!exp) return;
    this.store.snapshot();
    if (!Array.isArray(exp.关系物种) || !exp.关系物种.length) {
      exp.关系物种 = ['人形生物', '动物', '虫类', '触手', '魔物'].map((cat) => ({ 类别: cat, 次数: 0, 物种描述: '' }));
    }
    let row = exp.关系物种.find((x) => x.类别 === group);
    if (!row) {
      row = { 类别: group, 次数: 0, 物种描述: '' };
      exp.关系物种.push(row);
    }
    row.次数 = Math.max(0, num(row.次数) + delta);
    this.store.save();
  }

  addSexHistory() {
    const name = String(this.newSexHistoryName || '').trim();
    if (!name) { this.toast('请先填写性履历项目名称'); return; }
    const exp = (this.store.state.宿主.性经验 ||= {});
    exp.性履历 ||= [];
    this.store.snapshot();
    exp.性履历.push({
      id: `hist-${Date.now().toString(36)}`,
      行为: name,
      第一次: { 地点: '', 对象: '', 部位: '', 描述: '尚未发生' },
      最近: { 地点: '', 对象: '', 部位: '', 描述: '尚未发生' },
    });
    this.addingSexHistory = false;
    this.newSexHistoryName = '';
    this.store.save();
    this.toast(`已新增性履历项目：${name}`);
  }

  toggleEditSexHistory(id) {
    this.editingSexHistoryId = this.editingSexHistoryId === id ? null : id;
    this.editShFirstTarget = null;
    this.editShFirstLoc = null;
    this.editShFirstPart = null;
    this.editShFirstDesc = null;
    this.editShLastTarget = null;
    this.editShLastLoc = null;
    this.editShLastPart = null;
    this.editShLastDesc = null;
    return this.render();
  }

  saveSexHistory(id) {
    const list = this.store.state.宿主?.性经验?.性履历;
    const item = arr(list).find((x, idx) => (x.id || `hist-${idx}`) === id);
    if (!item) return;
    this.store.snapshot();
    item.第一次 ||= {};
    item.最近 ||= {};
    if (this.editShFirstTarget !== null) item.第一次.对象 = String(this.editShFirstTarget).trim();
    if (this.editShFirstLoc !== null) item.第一次.地点 = String(this.editShFirstLoc).trim();
    if (this.editShFirstPart !== null) item.第一次.部位 = String(this.editShFirstPart).trim();
    if (this.editShFirstDesc !== null) item.第一次.描述 = String(this.editShFirstDesc).trim();
    if (this.editShLastTarget !== null) item.最近.对象 = String(this.editShLastTarget).trim();
    if (this.editShLastLoc !== null) item.最近.地点 = String(this.editShLastLoc).trim();
    if (this.editShLastPart !== null) item.最近.部位 = String(this.editShLastPart).trim();
    if (this.editShLastDesc !== null) item.最近.描述 = String(this.editShLastDesc).trim();
    this.editingSexHistoryId = null;
    this.store.save();
    this.toast(`已更新「${item.行为 || item.项目}」性履历`);
  }

  setSettingsApiMode(mode) {
    if (!['follow_main', 'shared_custom', 'separate'].includes(mode)) return;
    const sys = this.store.state.系统;
    sys.接口设置 ||= {};
    sys.接口设置.模式 = mode;
    this.store.save();
    this.toast('已切换插件 API 路由模式');
  }

  saveSettingsApi() {
    const sys = this.store.state.系统;
    sys.接口设置 ||= { 模式: 'follow_main', 变量API: {}, 生成API: {} };
    const cfg = sys.接口设置;
    cfg.变量API ||= {};
    cfg.生成API ||= {};
    if (this.api_var_url !== undefined) cfg.变量API.url = String(this.api_var_url).trim();
    if (this.api_var_model !== undefined) cfg.变量API.model = String(this.api_var_model).trim();
    if (this.api_var_key !== undefined) cfg.变量API.key = String(this.api_var_key).trim();
    if (this.api_var_presetMode !== undefined) cfg.变量API.presetMode = this.api_var_presetMode;
    if (this.api_var_presetName !== undefined) cfg.变量API.presetName = String(this.api_var_presetName).trim();
    if (this.api_gen_url !== undefined) cfg.生成API.url = String(this.api_gen_url).trim();
    if (this.api_gen_model !== undefined) cfg.生成API.model = String(this.api_gen_model).trim();
    if (this.api_gen_key !== undefined) cfg.生成API.key = String(this.api_gen_key).trim();
    if (this.api_gen_presetMode !== undefined) cfg.生成API.presetMode = this.api_gen_presetMode;
    if (this.api_gen_presetName !== undefined) cfg.生成API.presetName = String(this.api_gen_presetName).trim();
    this.store.save();
    this.toast('已保存 API 与预设设置（本地存储）');
  }

  setPrimary(id) {
    if (!id) {
      this.store.snapshot();
      this.store.state.系统.主推主题 = '';
      this.store.save();
      this.toast('已清空主推主题，进入自由漫游零绑定模式');
      return;
    }
    if (!this.store.state.系统.主题线[id]) return;
    this.store.snapshot();
    this.store.state.系统.主推主题 = id;
    this.store.state.系统.主题线[id].状态 = '激活';
    const set = new Set(this.store.state.系统.激活主题线 || []);
    set.add(id);
    this.store.state.系统.激活主题线 = [...set];
    this.store.save();
  }

  async buy(id) {
    const item = (this.store.state.系统.商店?.货架 || []).find((x) => x.编号 === id || x.名称 === id);
    if (!item) return;
    const price = num(item.价格);
    const points = num(this.store.state.宿主.积分);
    if (points < price) {
      this.toast('积分不够');
      return;
    }
    this.store.snapshot();
    this.store.state.宿主.积分 = points - price;
    item.库存 = Math.max(0, num(item.库存) - 1);
    const shop = this.store.state.系统.商店;
    shop.背包 ||= [];
    const owned = shop.背包.find((x) => x.名称 === item.名称);
    if (owned) {
      owned.数量 = num(owned.数量 || 1) + 1;
    } else {
      shop.背包.push({
        名称: item.名称,
        类目: normalizeCategory(item.类目 || '未分类'),
        题材: genresOf(item),
        描述: item.简介 || '',
        描述已改: false,
        数量: 1,
        状态: '未装备',
        特殊: isSpecialItem(item) ? JSON.parse(JSON.stringify(item.特殊)) : {},
      });
    }
    const saved = this.store.save();
    if (saved && saved.ok === false) {
      this.store.undo();
      this.toast(`购买持久化失败：${saved.error || '存储受限'}`);
      return;
    }
    const linkedEventId = `buy:${id}:rev${this.store.revision}`;
    const receiptText = `已兑换【${item.名称}】（消耗 ${price} 积分，货架余 ${item.库存}，已入背包；请勿重复扣款）。`;
    this.deck.enqueueReceipt({
      module: 'shop',
      title: `购买回执 · ${item.名称}`,
      text: receiptText,
      linkedEventId,
      immutableMeta: { itemId: id, name: item.名称, price, stockAfter: item.库存, revision: this.store.revision },
    });
    this.toast('购买已入账并加入【指令舱】，可与正文合并发送（未覆盖当前输入）');
    if (this.open) this.render();
  }

  async runItemGeneration() {
    if (this.genBusy) return;
    const desc = String(this.genDesc || '').trim();
    const count = Math.min(10, Math.max(1, Number(this.genCount) || 1));
    const words = Math.min(3000, Math.max(100, Number(this.genWords) || 600));
    if (!desc) {
      this.genError = '先写一句商品方向或需求描述。';
      this.render();
      return;
    }
    const startEpoch = this.epoch;
    const startChatId = this.store.chatId;
    this.genError = '';
    this.genBusy = true;
    this.render();
    const apiCfg = this.store.state.系统?.接口设置;
    const ctx = this.host?.context?.() || {};
    const canHostAI = typeof ctx.generateRaw === 'function' || typeof ctx.generateQuietPrompt === 'function';
    const hasCustomGen = apiCfg?.模式 === 'separate'
      ? Boolean(apiCfg.生成API?.url && apiCfg.生成API?.model)
      : (apiCfg?.模式 === 'shared_custom' && Boolean(apiCfg.变量API?.url && apiCfg.变量API?.model));
    let items = [];
    if (canHostAI || hasCustomGen) {
      const { signal, release } = this.createAbortSignal();
      try {
        const routed = await callRoutedLLM({
          host: this.host,
          apiSettings: apiCfg,
          taskKind: 'generation',
          prompt: buildItemPrompt({ cats: this.genCats, body: this.genBody, genres: this.genGenres, desc, count, words }),
          systemPrompt: '只输出符合要求长度的商品 JSON 数组，不附带多余解释。',
          responseLength: Math.min(8000, 1200 + count * Math.max(700, Math.round(words * 1.6))),
          timeout: 120000,
          signal,
        });
        if (this.disposed || this.epoch !== startEpoch || this.store.chatId !== startChatId) return;
        items = parseGeneratedItems(routed.text, { cats: this.genCats, body: this.genBody, genres: this.genGenres, count, words });
        if (!items.length) throw new Error(`模型没有返回接近 ${words} 字、格式正确的商品`);
      } catch (error) {
        if (this.disposed || this.epoch !== startEpoch || this.store.chatId !== startChatId) return;
        this.genBusy = false;
        this.genError = `生成失败：${String(error.message || error)}`;
        this.render();
        return;
      } finally {
        release();
      }
    } else {
      items = demoGeneratedItems({ cats: this.genCats, body: this.genBody, genres: this.genGenres, desc, count, words });
      this.genError = '当前为本地视觉夹具（未配自定义生成 API 且无酒馆模型）；下面展示内置示例商品。';
    }
    const shop = this.store.state.系统.商店;
    shop.货架 ||= [];
    shop.货架.push(...items);
    shop.货架 = shop.货架.slice(-100);
    if (this.genCats.length) this.shopCats = [...this.genCats];
    if (this.genBody.length) this.shopBody = [...this.genBody];
    if (this.genGenres.length) this.shopGenres = [...this.genGenres];
    this.genBusy = false;
    this.store.save();
    this.render();
    this.toast(`已生成 ${items.length} 件商品，放进货架`);
  }

  syncItemPrompt() {
    if (!this.store.state.系统?.自动注入物品事实) {
      this.lastItemPrompt = '';
      try { this.host?.clearPrompt?.('HQ_ITEM_FACTS'); } catch {}
      return false;
    }
    const bag = arr(this.store.state.系统?.商店?.背包);
    const selected = bag.filter((item) => isWorn(item) || item.描述已改 || isSpecialItem(item));
    if (!selected.length) {
      this.lastItemPrompt = '';
      try { this.host?.clearPrompt?.('HQ_ITEM_FACTS'); } catch {}
      return false;
    }
    const lines = selected.slice(0, 12).map((item) => {
      const extra = specialOf(item)
        ? `｜特殊：${Object.entries(specialOf(item)).filter(([k, v]) => k !== '说明' && v != null && v !== '').map(([k, v]) => `${k}${typeof v === 'object' ? JSON.stringify(v) : v}`).join('，')}`
        : '';
      return `- ${item.名称}｜${normalizeCategory(item.类目)}｜${item.状态 || '未装备'}｜${String(item.描述 || item.简介 || '').trim()}${extra}`;
    });
    const block = `【背包物品事实｜最新描述】\n以下内容优先于同名旧描述；未列出的物品保持原样。\n${lines.join('\n')}`;
    this.lastItemPrompt = block;
    try {
      return Boolean(this.host?.setPrompt?.('HQ_ITEM_FACTS', block, { position: 1, depth: 1, role: 0, scan: false }));
    } catch {
      return false;
    }
  }

  saveItemDescription({ enqueueDeck = false } = {}) {
    const name = String(this.editingItem || '');
    const item = findBagItem(this.store.state, name);
    if (!item) {
      this.editError = '背包里找不到这件物品。';
      return this.render();
    }
    const desc = String(this.editDesc || '').trim();
    if (!desc) {
      this.editError = '描述不能为空。';
      return this.render();
    }
    this.store.snapshot();
    item.描述 = desc;
    item.描述已改 = true;
    this.editingItem = null;
    this.editError = '';
    this.store.save();
    const synced = this.syncItemPrompt();
    if (enqueueDeck) {
      this.deck.enqueueFact({
        module: 'bag',
        title: `物品说明同步 · ${item.名称}`,
        text: `背包物品【${item.名称}】（${item.状态 || '未装备'}）最新设定：${desc}`,
        dedupeKey: `item-desc:${item.名称}`,
      });
    }
    this.render();
    this.toast(enqueueDeck
      ? '物品描述已保存，并已加入【指令舱】随下轮正文发送'
      : (synced ? '描述已保存并开启自动参考注入' : '描述已保存（默认零自动注入，可在弹窗点“加入指令舱”主动发送）'));
  }

  applyWizardPreset(presetId) {
    const preset = WIZARD_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    this.wizardPresetId = preset.id;
    this.wizardDraft = {
      name: preset.name,
      sex: preset.sex,
      age: preset.age,
      race: preset.race,
      bodyDetail: preset.bodyDetail,
      surfaceJob: preset.surfaceJob,
      hiddenJob: preset.hiddenJob,
      height: preset.height,
      weight: preset.weight,
      cup: preset.cup,
      measurements: preset.measurements,
      appearance: preset.appearance,
      outfit: preset.outfit,
      personality: preset.personality,
      fantasyMode: preset.fantasyMode,
      eroticLevel: preset.eroticLevel,
      terminalMode: preset.terminalMode || '纯终端',
      person: preset.person,
      lengthPreset: preset.lengthPreset,
      diceEnabled: preset.diceEnabled,
      theme: preset.theme ?? '',
      worldPlace: preset.worldPlace,
      worldEnv: preset.worldEnv,
    };
    this.toast(`已套用开局预设：${preset.label}`);
    this.render();
  }

  saveWizard(saveToStore) {
    const form = this.root.querySelector('.hq-modal');
    if (!form) return;
    const get = (name) => form.querySelector(`[name="${name}"]`)?.value?.trim() || '';
    const getBool = (name) => Boolean(form.querySelector(`[name="${name}"]`)?.checked);
    const fields = {
      name: get('name') || '林晚',
      sex: get('sex') || '女',
      age: Number(get('age')) || 20,
      race: get('race') || '人类',
      bodyDetail: get('bodyDetail'),
      surfaceJob: get('surfaceJob') || '未定',
      hiddenJob: get('hiddenJob') || '尚无里身份',
      height: Number(get('height')) || 165,
      weight: Number(get('weight')) || 50,
      cup: get('cup') || 'C',
      measurements: get('measurements') || '85 / 59 / 88',
      appearance: get('appearance'),
      outfit: get('outfit'),
      personality: get('personality'),
      worldPlace: get('worldPlace'),
      worldEnv: get('worldEnv'),
      fantasyMode: normalizeFantasyMode(get('fantasyMode')),
      eroticLevel: Math.max(0, Math.min(100, Number(get('eroticLevel')) || 15)),
      terminalMode: normalizeTerminalMode(get('terminalMode')),
      person: get('person') || '第三人称',
      lengthPreset: get('lengthPreset') || 'standard',
      diceEnabled: getBool('diceEnabled'),
      theme: get('theme'),
    };
    const assembledText = composeWizardProfileText(fields);
    if (saveToStore) {
      this.store.snapshot();
      const h = this.store.state.宿主;
      h.姓名 = fields.name;
      h.性别 = fields.sex;
      h.年龄 = fields.age;
      h.种族 = fields.race;
      h.体质细节 = fields.bodyDetail;
      h.身份 = fields.surfaceJob;
      h.职业状态 = {
        ...(h.职业状态 || {}),
        表侧职业: fields.surfaceJob,
        里侧职业: fields.hiddenJob === '尚无里身份' ? '' : fields.hiddenJob,
        当前锚点状态: '日常',
      };
      h.外貌 = fields.appearance || h.外貌;
      h.身体 ||= {};
      h.身体.身高 = fields.height;
      h.身体.体重 = fields.weight;
      h.身体.罩杯 = fields.cup;
      h.身体.身体数据 ||= {};
      h.身体.身体数据.基础 ||= {};
      h.身体.身体数据.基础.身高 = fields.height;
      h.身体.身体数据.基础.体重 = fields.weight;
      h.身体.身体数据.基础.罩杯 = fields.cup;
      const mParts = fields.measurements.split('/').map((x) => Number(x.trim()));
      if (mParts[0]) h.身体.身体数据.基础.胸围 = mParts[0];
      if (mParts[1]) h.身体.身体数据.基础.腰围 = mParts[1];
      if (mParts[2]) h.身体.身体数据.基础.臀围 = mParts[2];
      h.性格 ||= {};
      h.性格.综合描述 = fields.personality || h.性格.综合描述;
      h.性格.综合 = fields.personality || h.性格.综合;
      this.store.state.世界 ||= {};
      if (fields.worldPlace) this.store.state.世界.地点 = fields.worldPlace;
      if (fields.worldEnv) this.store.state.世界.环境 = fields.worldEnv;
      this.store.state.世界.幻想模式 = fields.fantasyMode;
      this.store.state.世界.色情值 = fields.eroticLevel;
      this.store.state.系统.投影模式 = fields.terminalMode;
      this.store.state.系统.开启骰子检定 = fields.diceEnabled;
      this.store.state.系统.叙事设置 = {
        ...(this.store.state.系统.叙事设置 || {}),
        人称: fields.person,
        篇幅预设: fields.lengthPreset,
      };
      this.store.state.系统.主推主题 = fields.theme || '';
      if (!fields.theme) {
        this.store.state.系统.激活主题线 = [];
        for (const m of Object.values(this.store.state.系统.主题线 || {})) {
          if (m) m.状态 = '暂停';
        }
      }
      this.store.save();
    }
    this.modal = null;
    this.fillTextarea(assembledText);
    this.render();
  }

  setAnchorState(anchor) {
    if (!ANCHOR_STATES.includes(anchor)) return;
    this.store.snapshot();
    this.store.state.宿主.职业状态 ||= {};
    this.store.state.宿主.职业状态.当前锚点状态 = anchor;
    this.store.save();
    this.toast(`当前职业锚点状态已切换为：${anchor}`);
  }

  setWorldFantasyMode(mode) {
    const normalized = normalizeFantasyMode(mode);
    this.store.snapshot();
    this.store.state.世界.幻想模式 = normalized;
    this.store.save();
    this.syncWorldParamsToDeck({ silent: true });
    this.toast(`幻想模式已切换为：${normalized}`);
  }

  toggleEroticLock() {
    this.store.snapshot();
    const next = !(this.store.state.世界?.色情值锁定 !== false);
    this.store.state.世界.色情值锁定 = next;
    this.store.save();
    this.syncWorldParamsToDeck({ silent: true });
    this.toast(next ? '已锁定世界色情值基线' : '已解锁：允许随大范围事件微幅演化色情值');
  }

  syncWorldParamsToDeck({ silent = false } = {}) {
    const directive = buildWorldParamsDirective(this.store.state.世界, this.store.state.系统);
    this.deck.enqueueFact({
      module: 'world-params',
      title: `世界参数 · ${this.store.state.世界?.幻想模式 || '关闭'} / 色情 ${this.store.state.世界?.色情值 ?? 15}`,
      text: directive,
      dedupeKey: 'world-params-directive',
    });
    if (!silent) {
      this.toast('世界观、色情值与终端形态已同步到【指令舱】');
      this.render();
    }
  }

  pushFetishSliceToDeck() {
    const anchor = this.store.state.宿主?.职业状态?.当前锚点状态 || '日常';
    const defaultSlice = (anchor === '执勤' || anchor === '变身') ? '执勤战斗态' : '日常态';
    const sliceKey = this.fetishSliceMode || defaultSlice;
    const directive = buildFetishSliceDirective(this.store.state.宿主?.性癖?.列表, sliceKey);
    if (!directive) {
      this.toast(`当前没有达到 Lv.3 觉醒或包含「${sliceKey}」切片的性癖词条`);
      return;
    }
    this.deck.enqueueFact({
      module: 'fetish-slice',
      title: `性癖条件反射 · ${sliceKey}`,
      text: directive,
      dedupeKey: 'fetish-slice-directive',
    });
    this.toast(`已将「${sliceKey}」觉醒条件反射切片加入【指令舱】`);
    this.render();
  }

  runDiceRoll() {
    if (this.store.state.系统?.开启骰子检定 === false) {
      this.toast('当前处于纯叙事模式，请先在【设置】开启骰子检定');
      return;
    }
    const h = this.store.state.宿主 || {};
    const enc = this.store.state.世界?.当前遭遇 || {};
    let result = null;
    if (this.diceMode === 'combat') {
      result = rollCombatClash({
        basePower: h.战力?.基础强度 ?? 60,
        stamina: h.体力 ?? 60,
        posture: h.战力?.战斗姿态 || '非战斗',
        threatLevel: this.diceThreat || enc.威胁等级 || 1,
        chargeBonus: h.战力?.爆发充能 ?? 0,
        targetName: this.diceTarget || enc.名称 || '敌方目标',
        contextNote: this.diceNote || '',
      });
      if (enc.激活) {
        this.store.snapshot();
        enc.敌方韧性 = Math.max(0, Math.min(100, num(enc.敌方韧性) + result.enemyToughnessDelta));
        h.体力 = Math.max(0, Math.min(100, num(h.体力 ?? 60) + result.staminaDelta));
        this.store.save();
      }
    } else if (this.diceMode === 'escape') {
      result = rollEscapeCheck({
        basePower: h.战力?.基础强度 ?? 60,
        stamina: h.体力 ?? 60,
        currentProgress: enc.脱困进度 ?? 0,
        threatLevel: this.diceThreat || enc.威胁等级 || 1,
        contextNote: this.diceNote || '',
      });
      if (enc.激活) {
        this.store.snapshot();
        enc.脱困进度 = result.nextProgress;
        if (result.escaped) enc.激活 = false;
        this.store.save();
      }
    } else {
      result = rollDailySelfControl({
        spirit: h.精神 ?? 45,
        pressureLoad: this.dicePressure ?? 2,
        fetishLevel: this.diceFetishLv ?? 1,
        dc: this.diceDc || 13,
        contextNote: this.diceNote || '',
      });
    }
    this.lastDiceRoll = result;
    this.toast(`1d20 = ${result.d20} → ${result.tier}`);
    this.render();
  }

  pushDiceToDeck() {
    if (!this.lastDiceRoll?.factLine) {
      this.toast('请先掷骰生成检定结果');
      return;
    }
    this.deck.enqueueFact({
      module: 'dice',
      title: `1d20 检定 · ${this.lastDiceRoll.tier}`,
      text: this.lastDiceRoll.factLine,
      dedupeKey: `dice-roll-${this.diceMode}`,
    });
    this.toast('检定结果已写入【指令舱】');
    this.render();
  }

  adjustRoleHudStat(field, delta) {
    if (!['体力', '魔力'].includes(field)) return;
    this.store.snapshot();
    this.store.state.宿主[field] = Math.max(0, Math.min(100, num(this.store.state.宿主[field]) + delta));
    this.store.save();
  }

  setCombatPosture(posture) {
    if (!COMBAT_POSTURES.includes(posture)) return;
    this.store.snapshot();
    this.store.state.宿主.战力 ||= { 基础强度: 60, 爆发充能: 0, 战斗姿态: '非战斗' };
    this.store.state.宿主.战力.战斗姿态 = posture;
    this.store.save();
    this.toast(`已切换战斗姿态：${posture}`);
  }

  startDemoEncounter() {
    this.store.snapshot();
    this.store.state.世界.当前遭遇 = {
      激活: true,
      名称: '地下潜伏触手聚合体',
      威胁等级: 2,
      敌方韧性: 100,
      脱困进度: 15,
      核心主题: ['异种肉便器'],
      备注: '模拟战斗与脱困拔河遭遇，可通过上方 1d20 检定推进。',
    };
    this.store.state.宿主.战力 ||= { 基础强度: 65, 爆发充能: 20, 战斗姿态: '交锋中' };
    this.store.state.宿主.战力.战斗姿态 = '交锋中';
    this.store.save();
    this.toast('已展开遭遇战 HUD');
  }

  endEncounter() {
    this.store.snapshot();
    this.store.state.世界.当前遭遇 = {
      激活: false,
      名称: '',
      威胁等级: 1,
      敌方韧性: 100,
      脱困进度: 0,
      核心主题: [],
      备注: '',
    };
    if (this.store.state.宿主.战力) this.store.state.宿主.战力.战斗姿态 = '非战斗';
    this.store.save();
    this.toast('已结束当前遭遇');
  }

  addHypnosis() {
    const name = String(this.newHypnoName || '').trim();
    const content = String(this.newHypnoContent || '').trim();
    if (!name && !content) { this.toast('请填写催眠词条名或改写内容'); return; }
    this.store.snapshot();
    this.store.state.宿主.身体 ||= {};
    this.store.state.宿主.身体.催眠 = Array.isArray(this.store.state.宿主.身体.催眠) ? this.store.state.宿主.身体.催眠 : [];
    const tier = HYPNOSIS_TIERS.includes(this.newHypnoTier) ? this.newHypnoTier : '低阶';
    this.store.state.宿主.身体.催眠.push({
      id: `hyp-${Date.now().toString(36)}`,
      层级: tier,
      类型: `${tier}催眠暗示`,
      媒介: String(this.newHypnoMedium || '').trim(),
      词条名: name || `${tier}暗示`,
      激发口令: String(this.newHypnoTrigger || '').trim(),
      强度: Math.max(0, Math.min(100, num(this.newHypnoStrength ?? 40))),
      内容: content || name,
      持续: String(this.newHypnoDuration || '48小时').trim(),
      解除条件: String(this.newHypnoRelease || '').trim(),
      描述: '',
    });
    this.addingHypno = false;
    this.newHypnoName = '';
    this.newHypnoMedium = '';
    this.newHypnoTrigger = '';
    this.newHypnoContent = '';
    this.newHypnoRelease = '';
    this.store.save();
    this.toast(`已添加催眠词条：${name || tier}`);
  }

  saveHypnosis(id) {
    const list = this.store.state.宿主?.身体?.催眠;
    const item = arr(list).find((h, idx) => (h.id || `hyp-${idx}`) === id);
    if (!item) return;
    this.store.snapshot();
    if (this.editHypnoTier && HYPNOSIS_TIERS.includes(this.editHypnoTier)) item.层级 = this.editHypnoTier;
    if (this.editHypnoStrength !== null) item.强度 = Math.max(0, Math.min(100, num(this.editHypnoStrength)));
    if (this.editHypnoMedium !== null) item.媒介 = String(this.editHypnoMedium).trim();
    if (this.editHypnoTrigger !== null) item.激发口令 = String(this.editHypnoTrigger).trim();
    if (this.editHypnoContent !== null) item.内容 = String(this.editHypnoContent).trim();
    if (this.editHypnoRelease !== null) item.解除条件 = String(this.editHypnoRelease).trim();
    this.editingHypnoId = null;
    this.store.save();
    this.toast(`已更新催眠词条：${item.词条名 || item.类型}`);
  }

  deleteHypnosis(id) {
    const list = this.store.state.宿主?.身体?.催眠;
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((h, i) => (h.id || `hyp-${i}`) === id);
    if (idx < 0) return;
    this.store.snapshot();
    list.splice(idx, 1);
    this.store.save();
    this.toast('已解除该催眠词条');
  }

  setStoryStage(stageId) {
    if (!STORY_STAGES.some((s) => s.id === stageId)) return;
    this.store.snapshot();
    this.store.state.世界.剧情引擎 ||= {};
    this.store.state.世界.剧情引擎.当前阶段 = stageId;
    this.store.save();
    this.syncStoryEngineToDeck({ silent: true });
    this.toast(`当前剧情阶段已设为【${stageId}】`);
  }

  toggleStoryLock() {
    this.store.snapshot();
    this.store.state.世界.剧情引擎 ||= { 当前阶段: '和平日常', 锁死当前阶段: false, 下一阶段预设: '自由无干预', 节奏备注: '' };
    const nextLock = !Boolean(this.store.state.世界.剧情引擎.锁死当前阶段);
    this.store.state.世界.剧情引擎.锁死当前阶段 = nextLock;
    this.store.save();
    this.syncStoryEngineToDeck({ silent: true });
    this.toast(nextLock ? `🔒 已锁死当前阶段：${this.store.state.世界.剧情引擎.当前阶段}` : '🔓 已解锁剧情阶段自由推进');
  }

  syncStoryEngineToDeck({ silent = false } = {}) {
    const directive = buildStoryEngineDirective(this.store.state.世界?.剧情引擎);
    if (directive) {
      this.deck.enqueueFact({
        module: 'story-engine',
        title: `剧情阶段控制 · ${this.store.state.世界?.剧情引擎?.当前阶段 || '默认'}${this.store.state.世界?.剧情引擎?.锁死当前阶段 ? ' 🔒' : ''}`,
        text: directive,
        dedupeKey: 'story-engine-directive',
      });
      if (!silent) {
        this.toast('剧情阶段控制指令已同步到【指令舱】');
        this.render();
      }
    } else if (!silent) {
      this.toast('当前为自由无干预且未设备注，无需额外指令');
    }
  }

  addClue() {
    const title = String(this.newClueTitle || '').trim();
    if (!title) { this.toast('请先填写线索标题'); return; }
    this.store.snapshot();
    this.store.state.系统.线索簿 ||= [];
    const stamp = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    this.store.state.系统.线索簿.push({
      id: `clue-${Date.now().toString(36)}`,
      标题: title,
      来源: String(this.newClueSource || '手动记录').trim(),
      地点: String(this.newClueLoc || '').trim(),
      摘要: String(this.newClueSummary || '').trim(),
      相关主题: String(this.newClueTheme || '').trim(),
      状态: '待探索',
      记录时间: stamp,
    });
    this.addingClue = false;
    this.newClueTitle = '';
    this.newClueSource = '';
    this.newClueLoc = '';
    this.newClueTheme = '';
    this.newClueSummary = '';
    this.store.save();
    this.toast(`已记录新线索：${title}`);
  }

  triggerClue(id) {
    const list = this.store.state.系统?.线索簿;
    const clue = arr(list).find((c, idx) => (c.id || `clue-${idx}`) === id);
    if (!clue) return;
    this.store.snapshot();
    clue.状态 = '已触发';
    const triggerText = buildClueTriggerText(clue);
    this.store.save();
    this.fillTextarea(triggerText);
    this.toast(`已填入线索触发文本并标记【${clue.标题}】为已触发`);
  }

  cycleClueStatus(id) {
    const list = this.store.state.系统?.线索簿;
    const clue = arr(list).find((c, idx) => (c.id || `clue-${idx}`) === id);
    if (!clue) return;
    const order = ['待探索', '已触发', '已忽略'];
    this.store.snapshot();
    clue.状态 = order[(order.indexOf(clue.状态) + 1) % order.length];
    this.store.save();
  }

  deleteClue(id) {
    const list = this.store.state.系统?.线索簿;
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((c, i) => (c.id || `clue-${i}`) === id);
    if (idx < 0) return;
    this.store.snapshot();
    list.splice(idx, 1);
    this.store.save();
  }

  archiveMainTask() {
    const main = this.store.state.系统?.主线任务;
    if (!main || !main.标题) { this.toast('当前无主线任务可归档'); return; }
    this.store.snapshot();
    this.store.state.系统.过往任务 ||= [];
    const stamp = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    this.store.state.系统.过往任务.unshift({
      id: `past-${Date.now().toString(36)}`,
      编号: main.编号 || 'M',
      标题: main.标题,
      类型: '主线',
      结局: '已完成',
      奖惩摘要: [main.奖励, main.惩罚].filter(Boolean).join(' · ') || '已结项',
      归档时间: stamp,
    });
    this.store.state.系统.主线任务 = { 编号: '待发布', 标题: '等待系统派发新主线', 时限: '', 目标: '', 判定: '', 奖励: '', 惩罚: '' };
    this.store.save();
    this.toast('已将当前主线任务归档至【过往任务归档】');
  }

  archiveSideTask(idx) {
    const list = this.store.state.系统?.支线任务;
    if (!Array.isArray(list) || idx < 0 || idx >= list.length) return;
    this.store.snapshot();
    const [task] = list.splice(idx, 1);
    this.store.state.系统.过往任务 ||= [];
    const stamp = new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    this.store.state.系统.过往任务.unshift({
      id: `past-${Date.now().toString(36)}`,
      编号: task.编号 || 'S',
      标题: task.标题 || '支线任务',
      类型: '支线',
      结局: '已完成',
      奖惩摘要: [task.奖励, task.惩罚].filter(Boolean).join(' · ') || '已归档',
      归档时间: stamp,
    });
    this.store.save();
    this.toast(`已归档支线任务：${task.标题}`);
  }

  setNarrativePerson(personId) {
    if (!NARRATIVE_PERSONS.some((p) => p.id === personId)) return;
    this.store.snapshot();
    this.store.state.系统.叙事设置 ||= {};
    this.store.state.系统.叙事设置.人称 = personId;
    this.store.save();
    this.syncNarrativeToDeck({ silent: true });
    this.toast(`已切换为「${personId}」并同步指令舱`);
  }

  setNarrativeLength(presetId) {
    if (!NARRATIVE_LENGTH_PRESETS.some((p) => p.id === presetId)) return;
    this.store.snapshot();
    this.store.state.系统.叙事设置 ||= {};
    this.store.state.系统.叙事设置.篇幅预设 = presetId;
    this.store.save();
    this.syncNarrativeToDeck({ silent: true });
    const label = NARRATIVE_LENGTH_PRESETS.find((p) => p.id === presetId)?.label || presetId;
    this.toast(`已切换篇幅预设：${label}`);
  }

  toggleDiceCheck() {
    this.store.snapshot();
    const next = !(this.store.state.系统?.开启骰子检定 !== false);
    this.store.state.系统.开启骰子检定 = next;
    this.store.save();
    this.toast(next ? '已开启本地 1d20 骰子检定' : '已切为纯叙事模式（关闭骰子检定）');
  }

  toggleActionChoices() {
    this.store.snapshot();
    this.store.state.系统.叙事设置 ||= {};
    const next = !(this.store.state.系统.叙事设置.启用四行动美化 !== false);
    this.store.state.系统.叙事设置.启用四行动美化 = next;
    this.store.save();
    this.actionChoices?.scan?.();
    this.syncNarrativeToDeck({ silent: true });
    this.toast(next ? '已开启 4 行动抉择交互框美化' : '已关闭 4 行动交互框美化');
  }

  syncNarrativeToDeck({ silent = false } = {}) {
    const directive = buildNarrativeDirective(this.store.state.系统?.叙事设置);
    this.deck.enqueueFact({
      module: 'narrative',
      title: `叙事人称与篇幅 · ${this.store.state.系统?.叙事设置?.人称 || '第三人称'}`,
      text: directive,
      dedupeKey: 'narrative-settings-directive',
    });
    if (!silent) {
      this.toast('叙事人称与篇幅规范已加入【指令舱】');
      this.render();
    }
  }

  async copyActionChoiceRegex() {
    const json = JSON.stringify(buildActionChoiceRegexPreset(), null, 2);
    try {
      await navigator.clipboard.writeText(json);
      this.toast('已复制 SillyTavern 4 行动正则脚本 JSON，可在酒馆正则扩展中直接导入');
    } catch {
      this.fillTextarea(json);
      this.toast('剪贴板不可用，已将正则 JSON 填入输入框便于复制');
    }
  }

  async fillTextarea(text) {
    if (this.host.setTextarea(text)) {
      this.toast('已填入输入框，未发送');
    } else {
      try {
        await navigator.clipboard.writeText(text);
        this.toast('输入框不可用，已复制到剪贴板');
      } catch {
        this.toast('没有找到输入框');
      }
    }
    this.modal = null;
    this.render();
  }

  messageKey(message, index) {
    const id = message?.mesId ?? message?.id ?? message?.message_id;
    if (id != null) return `id:${id}`;
    const text = String(message?.mes || '');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return `i:${index}:h:${hash}`;
  }

  lastAssistantMessage() {
    const messages = this.host?.messages?.() || [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (!message || message.is_user || message.is_system || !message.mes) continue;
      return { message, index: i, key: this.messageKey(message, i) };
    }
    return null;
  }

  onHostMessage() {
    this.actionChoices?.scheduleScan?.();
    const c1 = this.store.state.系统?.C1;
    if (!c1?.启用 || !c1.自动) return;
    const c3 = this.store.state.系统?.C3;
    ensureC3Day(c3);
    if (this.c3.timer) return;
    if (c3?.启用 && Number(c3.今日次数) >= Number(c3.每日上限)) {
      this.c3Status = '今日预算已用尽，自动补记暂停';
      this.status = { phase: 'C3 预算已用尽', message: `今日自动补记已达到 ${c3.每日上限} 次；可在系统页调高预算或明天再试。`, busy: false };
      if (this.open) this.render();
      return;
    }
    const messages = this.host?.messages?.() || [];
    const tail = messages[messages.length - 1];
    if (!tail || tail.is_user || tail.is_system || !tail.mes) return;
    const latest = this.lastAssistantMessage();
    if (!latest || latest.key === c1.最后处理消息) return;
    if (latest.key === this.c1.failedKey) return;
    if (this.c1.pendingKey === latest.key) return;
    if (this.c1.timer) clearTimeout(this.c1.timer);
    this.c1.pendingKey = latest.key;
    const delay = Math.max(1200, (Number(c1.冷却秒) || 4) * 1000);
    this.status = { phase: 'C1 已排队', message: `等待 ${Math.round(delay / 1000)} 秒后自动补记最新回复。`, busy: false };
    if (this.open) this.render();
    this.c1.timer = setTimeout(() => {
      this.c1.timer = null;
      this.c1.pendingKey = '';
      this.runAuto(latest);
    }, delay);
  }

  onHostGenerationStarted() {
    for (const entry of this.deck.entries) {
      if (entry.status === 'staged') entry.status = 'awaiting_confirm';
    }
    this.deck.persist();
  }

  onHostMessageSent() {
    const msgs = (this.host?.messages?.() || []).filter((m) => m && !m.is_system);
    const lastUser = [...msgs].reverse().find((m) => m.is_user && m.mes);
    if (lastUser?.mes) {
      this.deck.confirmSent(lastUser.mes);
    } else {
      this.deck.markUnknown();
    }
  }

  onHostContextChanged() {
    this.actionChoices?.scheduleScan?.();
    for (const ctrl of this.abortControllers) {
      try { ctrl.abort(); } catch {}
    }
    this.abortControllers.clear();
    this.c1.failedKey = '';
  }

  async runSettingsApiTest(kind = 'variable') {
    this.saveSettingsApi();
    this.apiTestStatus[kind] = '探测中…';
    if (this.open) this.render();
    const res = await testApiRoute({
      host: this.host,
      apiSettings: this.store.state.系统?.接口设置,
      taskKind: kind,
    });
    if (this.disposed) return;
    this.apiTestStatus[kind] = res.message;
    this.toast(res.message);
    if (this.open) this.render();
  }

  async readMvuForMigration() {
    try {
      if (typeof this.host?.getCardMvu !== 'function') throw new Error('当前无酒馆 MVU 读取接口');
      const res = await this.host.getCardMvu();
      this.migrationInput = JSON.stringify(res.data || res.stat, null, 2);
      this.migrationMessage = '已读取最新楼层 MVU 变量，点击「生成只读迁移预览」检查映射结果。';
      this.previewMigrationUI();
    } catch (error) {
      this.migrationMessage = `读取失败：${String(error?.message || error)}`;
      if (this.open) this.render();
    }
  }

  previewMigrationUI() {
    this.migrationPreview = previewMigration({
      sourceType: 'auto',
      legacyData: this.migrationInput,
      targetState: this.store.state,
      targetRevision: this.store.revision,
      lastMigrationDigest: this.store.lastMigrationDigest,
    });
    if (this.open) this.render();
  }

  commitMigrationUI() {
    if (!this.migrationPreview?.ok) this.previewMigrationUI();
    if (!this.migrationPreview?.ok) return;
    const storage = typeof localStorage !== 'undefined' ? localStorage : null;
    const res = commitMigrationToLegacyStore({
      preview: this.migrationPreview,
      store: this.store,
      backupStorage: storage,
    });
    if (res.ok) {
      this.migrationMessage = `导入完成：更新 ${res.appliedOps} 项（已保存备份 ${res.backupKey}，可随时回滚）。`;
      this.migrationPreview = null;
      this.toast('P3 迁移已完成并创建备份');
    } else {
      this.migrationMessage = `导入失败：${res.message || '未知错误'}`;
    }
    if (this.open) this.render();
  }

  rollbackMigrationUI() {
    const storage = typeof localStorage !== 'undefined' ? localStorage : null;
    const res = rollbackLegacyMigration({ store: this.store, backupStorage: storage });
    if (res.ok) {
      this.migrationMessage = `已回滚至迁移前备份态（备份时间 ${res.restoredFrom}）。`;
      this.toast('已回滚至迁移前状态');
    } else {
      this.migrationMessage = `回滚失败：${res.message}`;
    }
    if (this.open) this.render();
  }

  approveCandidate(index) {
    const item = this.pendingCandidates[index];
    if (!item) return;
    const op = { op: item.op, path: item.path, value: item.value, ...(item.key !== undefined ? { key: item.key } : {}) };
    const res = this.store.applyOps([op]);
    if (res.applied > 0) {
      this.pendingCandidates.splice(index, 1);
      this.toast(`已应用候选修改：${item.path}`);
    } else {
      this.toast(`候选应用失败：${res.rejected?.[0]?.reason || '未知'}`);
    }
    if (this.open) this.render();
  }

  dismissCandidate(index) {
    if (index < 0 || index >= this.pendingCandidates.length) return;
    this.pendingCandidates.splice(index, 1);
    this.toast('已丢弃该条低置信候选');
    if (this.open) this.render();
  }

  async runAuto(latest, { manual = false } = {}) {
    const c1 = this.store.state.系统?.C1;
    if (!c1) return;
    if (!manual && (!c1.启用 || !c1.自动)) return;
    const c3 = this.store.state.系统?.C3;
    ensureC3Day(c3);
    if (!manual) this.c3.retryCount = this.c3.retryKey === latest?.key ? this.c3.retryCount : 0;
    if (!manual && c3?.启用 && Number(c3.今日次数) >= Number(c3.每日上限)) {
      this.c3Status = '今日预算已用尽';
      this.status = { phase: 'C3 预算已用尽', message: `今日自动补记已达到 ${c3.每日上限} 次。`, busy: false };
      if (this.open) this.render();
      return;
    }
    if (this.c1.busy) {
      this.c1.pendingKey = latest?.key || '';
      return;
    }
    if (!latest) {
      this.status = { phase: '没有可补记的回复', message: '先让角色回复一层，再试。', busy: false };
      if (this.open) this.render();
      return;
    }
    if (this.host?.isGenerating?.()) {
      this.status = { phase: '正文生成中', message: 'C1 会等这轮生成结束后再补记。', busy: false };
      if (this.open) this.render();
      return;
    }

    const startEpoch = this.epoch;
    const startChatId = this.store.chatId;
    const startMsgVer = this.host?.messageVersion?.() || latest.key;
    let baseRevision = null;
    if (!manual && c3?.启用) {
      c3.今日次数 = (Number(c3.今日次数) || 0) + 1;
      this.c3Status = `运行中 · 今日 ${c3.今日次数}/${c3.每日上限}`;
      this.store.save();
      baseRevision = this.store.revision;
    }

    this.c1.busy = true;
    this.status = { phase: manual ? '手动补记中' : 'C3 自动补记中', message: `读取最近对话，处理消息 ${latest.key}…`, busy: true };
    if (this.open) this.render();
    let retryScheduled = false;
    const { signal, release } = this.createAbortSignal();
    try {
      const result = await runSidecar({
        host: this.host,
        store: this.store,
        mode: manual ? 'manual' : 'auto',
        baseRevision,
        apiSettings: this.store.state.系统?.接口设置,
        candidateMode: true,
        signal,
      });
      if (this.disposed || this.epoch !== startEpoch || this.store.chatId !== startChatId || (this.host?.messageVersion?.() || latest.key) !== startMsgVer) {
        return;
      }

      if (result.telemetry) {
        this.lastTelemetry = result.telemetry;
        if (c3) {
          c3.今日尝试 = (Number(c3.今日尝试) || 0) + 1;
          c3.累计字符 = (Number(c3.累计字符) || 0) + (result.telemetry.promptChars || 0) + (result.telemetry.responseChars || 0);
          c3.最近耗时ms = result.telemetry.durationMs || 0;
        }
      }

      if (result.parseError) {
        c1.最后结果 = '解析失败（未标记完成）';
        this.c1.failedKey = latest.key;
        this.status = { phase: '候选 JSON 解析失败', message: result.parseError, busy: false };
        this.c3Status = '解析异常，未消费为无变化';
        this.store.save();
        return;
      }

      this.pendingCandidates = Array.isArray(result.needsReview) ? result.needsReview : [];
      this.c1.failedKey = '';
      c1.最后处理消息 = latest.key;
      c1.最后运行 = new Date().toISOString();
      c1.最后结果 = result.conflict
        ? '冲突未应用'
        : (result.empty && !this.pendingCandidates.length
          ? '没有发现变化'
          : `自动 ${result.applied || 0} 条${this.pendingCandidates.length ? ` · 待确认 ${this.pendingCandidates.length} 条` : ''}`);
      c1.运行次数 = (Number(c1.运行次数) || 0) + 1;
      if (c3?.启用) {
        if (result.conflict) c3.冲突 = (Number(c3.冲突) || 0) + 1;
        c3.重试.次数 = 0;
        c3.重试.下次 = '';
        c3.审计 = [...(Array.isArray(c3.审计) ? c3.审计 : []), {
          时间: new Date().toISOString(),
          消息: String(latest.key).slice(0, 40),
          模式: manual ? 'manual' : 'auto',
          结果: c1.最后结果,
          应用: Number(result.applied) || 0,
          拒绝: Number(result.rejected?.length) || 0,
          冲突: Boolean(result.conflict),
        }].slice(-20);
        this.c3Status = result.conflict ? '检测到并发冲突，本次未应用' : c1.最后结果;
      }
      this.c3.retryCount = 0;
      this.c3.retryKey = '';
      this.status = {
        phase: c1.最后结果,
        message: result.conflict
          ? '生成补丁期间状态已被其他操作改写；本次补丁已放弃，可稍后手动重试。'
          : (result.rejected?.length
            ? `${result.rejected.length} 条被拒绝：${result.rejected.map((x) => x.reason).join('；')}`
            : (this.pendingCandidates.length ? `已自动应用 ${result.applied || 0} 条；另有 ${this.pendingCandidates.length} 条低置信候选待人工确认。` : '高置信状态已写入插件 localStorage；卡内 MVU 未被改写。')),
        busy: false,
      };
      this.store.save();
    } catch (error) {
      if (this.disposed || this.epoch !== startEpoch || this.store.chatId !== startChatId || error?.name === 'AbortError') return;
      c1.最后结果 = '补记失败';
      const attempts = (Number(this.c3.retryCount) || 0) + 1;
      const maxRetry = Number(c3?.重试?.最大) || 0;
      if (!manual && c3?.启用 && attempts <= maxRetry) {
        retryScheduled = true;
        this.c3.retryCount = attempts;
        this.c3.retryKey = latest.key;
        this.c1.failedKey = '';
        c3.重试.次数 = attempts;
        c3.重试.下次 = new Date(Date.now() + attempts * 8000).toISOString();
        this.c3Status = `失败，准备第 ${attempts}/${maxRetry} 次重试`;
        this.status = { phase: '补记失败，准备重试', message: `${String(error.message || error)}；${attempts * 8} 秒后重试。`, busy: false };
        this.store.save();
        if (this.c3.timer) clearTimeout(this.c3.timer);
        this.c3.timer = setTimeout(() => {
          this.c3.timer = null;
          if (!this.disposed && this.epoch === startEpoch) this.runAuto(latest);
        }, attempts * 8000);
      } else {
        this.c1.failedKey = latest.key;
        this.c3.retryCount = 0;
        this.c3.retryKey = '';
        if (c3?.启用) {
          c3.重试.次数 = 0;
          c3.重试.下次 = '';
          c3.审计 = [...(Array.isArray(c3.审计) ? c3.审计 : []), {
            时间: new Date().toISOString(),
            消息: String(latest.key).slice(0, 40),
            模式: manual ? 'manual' : 'auto',
            结果: '失败',
            应用: 0,
            拒绝: 0,
            冲突: false,
          }].slice(-20);
          this.c3Status = '失败，已停止自动重试';
        }
        this.status = { phase: '补记失败', message: String(error.message || error), busy: false };
        this.store.save();
      }
    } finally {
      release();
      this.c1.busy = false;
      if (!this.disposed && this.open) this.render();
      if (!retryScheduled && !this.disposed && this.epoch === startEpoch) {
        const next = this.lastAssistantMessage();
        if (!manual && next && next.key !== this.store.state.系统?.C1?.最后处理消息 && next.key !== this.c1.failedKey) {
          this.c1.pendingKey = next.key;
          this.c1.timer = setTimeout(() => {
            this.c1.timer = null;
            this.c1.pendingKey = '';
            if (!this.disposed && this.epoch === startEpoch) this.onHostMessage();
          }, 1400);
        }
      }
    }
  }

  async readCardC2() {
    const c2 = this.store.state.系统?.C2;
    if (!c2) return;
    if (this.c2.busy) return;
    this.c2.busy = true;
    this.c2Status = '读取中';
    this.c2Message = '正在读取最新楼层的 MvuData…';
    if (this.open) this.render();
    try {
      const result = await this.host.getCardMvu();
      const envelope = normalizeCardEnvelope(result.data);
      const cardView = extractView(envelope.stat);
      const mine = pluginView(this.store.state);
      const diff = diffViews(cardView, mine);
      this.c2.stat = envelope.stat;
      this.c2.data = envelope.data;
      this.c2.writable = Boolean(result.writable);
      this.c2.diff = diff;
      c2.卡片哈希 = statHash(envelope.stat);
      c2.插件哈希 = viewHash(mine);
      c2.差异 = diff.count;
      c2.最后读取 = new Date().toISOString();
      c2.最后结果 = `已读取 · 差异 ${diff.count} 项`;
      this.c2Status = c2.最后结果;
      this.c2Message = diff.count
        ? `发现 ${diff.count} 项差异；可同步到插件，或确认后写回卡片。`
        : '卡片与插件在同步字段上一致。';
      this.store.save();
    } catch (error) {
      this.c2Status = '读取失败';
      this.c2Message = String(error?.message || error);
      c2.最后结果 = this.c2Status;
      this.store.save();
    } finally {
      this.c2.busy = false;
      if (this.open) this.render();
    }
  }

  mirrorCardC2() {
    const c2 = this.store.state.系统?.C2;
    if (!c2) return;
    if (!this.c2.stat) {
      this.c2Status = '尚未读取';
      this.c2Message = '先读取卡片，才能把卡片快照同步到插件。';
      return;
    }
    const cardView = extractView(this.c2.stat);
    this.store.snapshot();
    const changed = applyViewToPlugin(this.store.state, cardView);
    const diff = diffViews(cardView, pluginView(this.store.state));
    c2.差异 = diff.count;
    c2.插件哈希 = viewHash(pluginView(this.store.state));
    c2.最后同步 = new Date().toISOString();
    c2.最后结果 = `卡片 → 插件 ${changed} 项`;
    this.c2.diff = diff;
    this.c2Status = c2.最后结果;
    this.c2Message = changed ? '插件快照已更新；卡内 MVU 未被改写。' : '插件已与卡片一致，没有需要镜像的字段。';
    this.store.save();
    if (this.open) this.render();
  }

  async writeCardC2() {
    const c2 = this.store.state.系统?.C2;
    if (!c2) return;
    if (!c2.启用) {
      this.c2Status = 'C2 未启用';
      this.c2Message = '先开启卡片桥，并确认“允许写卡”。';
      return;
    }
    if (c2.模式 !== '可写') {
      this.c2Status = '只读模式';
      this.c2Message = '切到“允许写卡”后，才会真正调用 Mvu.replaceMvuData。';
      return;
    }
    if (!this.c2.stat || !this.c2.data || !this.c2.writable) {
      this.c2Status = '不可写';
      this.c2Message = '当前 MVU 返回的不是完整 MvuData，或尚未读取卡片；先重新读取。';
      return;
    }
    if (this.c2.busy) return;
    this.c2.busy = true;
    this.c2Status = '写卡前检查';
    this.c2Message = '重新读取卡片，检查是否被其他楼层或操作改写…';
    if (this.open) this.render();
    try {
      const fresh = await this.host.getCardMvu();
      const freshEnvelope = normalizeCardEnvelope(fresh.data);
      const freshHash = statHash(freshEnvelope.stat);
      if (freshHash !== c2.卡片哈希) {
        this.c2Status = '检测到卡片已变化';
        this.c2Message = '写卡前哈希不一致，本次未写入。请重新读取后再操作。';
        c2.冲突 = (Number(c2.冲突) || 0) + 1;
        c2.最后结果 = this.c2Status;
        this.store.save();
        return;
      }
      const next = JSON.parse(JSON.stringify(this.c2.data));
      const changed = applyStateToCard(next.stat_data, this.store.state);
      if (!changed.length) {
        this.c2Status = '没有可写差异';
        this.c2Message = '插件字段与卡片一致；没有写入。';
        c2.最后结果 = this.c2Status;
        this.store.save();
        return;
      }
      this.c2.snapshot = JSON.parse(JSON.stringify(this.c2.data));
      await this.host.replaceCardMvu(next);
      this.c2.data = next;
      this.c2.stat = next.stat_data;
      c2.卡片哈希 = statHash(next.stat_data);
      const diff = diffViews(extractView(next.stat_data), pluginView(this.store.state));
      this.c2.diff = diff;
      c2.差异 = diff.count;
      c2.最后同步 = new Date().toISOString();
      c2.写入次数 = (Number(c2.写入次数) || 0) + 1;
      c2.最后结果 = `插件 → 卡片 ${changed.length} 项`;
      this.c2Status = c2.最后结果;
      this.c2Message = `已通过 Mvu.replaceMvuData 写回 ${changed.length} 个字段；保留完整 MvuData。`;
      this.store.save();
    } catch (error) {
      this.c2Status = '写卡失败';
      this.c2Message = String(error?.message || error);
      c2.最后结果 = this.c2Status;
      this.store.save();
    } finally {
      this.c2.busy = false;
      if (this.open) this.render();
    }
  }

  async undoCardC2() {
    const c2 = this.store.state.系统?.C2;
    if (!c2 || !this.c2.snapshot) {
      this.c2Status = '没有写卡快照';
      this.c2Message = '至少成功写卡一次，才能撤销。';
      return;
    }
    this.c2.busy = true;
    this.c2Status = '撤销写卡';
    this.c2Message = '正在恢复写卡前的完整 MvuData…';
    if (this.open) this.render();
    try {
      const fresh = await this.host.getCardMvu();
      const freshHash = statHash(normalizeCardEnvelope(fresh.data).stat);
      if (freshHash !== c2.卡片哈希) {
        this.c2Status = '卡片已变化，不能撤销';
        this.c2Message = '撤销前哈希不一致，未覆盖当前卡片。请重新读取后再决定。';
        c2.冲突 = (Number(c2.冲突) || 0) + 1;
        c2.最后结果 = this.c2Status;
        this.store.save();
        return;
      }
      const previous = JSON.parse(JSON.stringify(this.c2.snapshot));
      await this.host.replaceCardMvu(previous);
      this.c2.data = previous;
      this.c2.stat = previous.stat_data;
      this.c2.snapshot = null;
      c2.卡片哈希 = statHash(previous.stat_data);
      const diff = diffViews(extractView(previous.stat_data), pluginView(this.store.state));
      this.c2.diff = diff;
      c2.差异 = diff.count;
      c2.最后同步 = new Date().toISOString();
      c2.最后结果 = '已撤销上一次写卡';
      this.c2Status = c2.最后结果;
      this.c2Message = '完整 MvuData 已恢复；插件 localStorage 未被回滚。';
      this.store.save();
    } catch (error) {
      this.c2Status = '撤销失败';
      this.c2Message = String(error?.message || error);
    } finally {
      this.c2.busy = false;
      if (this.open) this.render();
    }
  }

  async runC1Now() {
    return this.runAuto(this.lastAssistantMessage(), { manual: true });
  }

  async runSync() {
    return this.runC1Now();
  }

  toast(message) {
    const el = document.createElement('div');
    el.className = 'hq-toast';
    el.textContent = message;
    this.root?.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }
}

return { UI, profileText };
})();

// ---- index.js ----
let host = null;
let store = null;
let ui = null;
let listeners = [];
let active = false;
let sessionEpoch = 0;

function disposeUi() {
  try { ui?.unmount(); } catch {}
  ui = null;
}

function bindChat(chatId) {
  sessionEpoch += 1;
  const boundEpoch = sessionEpoch;
  disposeUi();
  store = new Store(chatId);
  store.load();
  ui = new UI({ host, store, epoch: boundEpoch });
  ui.mount();
}

function bindEvents() {
  if (!host) return;
  listeners.push(host.on('CHAT_CHANGED', () => {
    if (!active) return;
    bindChat(host.chatId());
  }));
  listeners.push(host.on('GENERATION_STARTED', () => {
    if (!active || !ui) return;
    ui.onHostGenerationStarted?.();
  }));
  listeners.push(host.on('MESSAGE_SENT', () => {
    if (!active || !ui) return;
    ui.onHostMessageSent?.();
    if (ui.open) ui.render();
  }));
  listeners.push(host.on('GENERATION_ENDED', () => {
    if (!active || !ui) return;
    ui.onHostMessage();
    if (ui.open) ui.render();
  }));
  listeners.push(host.on('MESSAGE_RECEIVED', () => {
    if (!active || !ui) return;
    ui.onHostMessage();
    if (ui.open) ui.render();
  }));
  for (const evt of ['MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED']) {
    listeners.push(host.on(evt, () => {
      if (!active || !ui) return;
      ui.onHostContextChanged?.(evt);
    }));
  }
}

async function onActivate() {
  if (active) return;
  active = true;
  try {
    host = await new Host().ready();
    bindChat(host.chatId());
    bindEvents();
    window.HQSystem = {
      host,
      get store() { return store; },
      get ui() { return ui; },
      open: () => ui?.openDrawer(),
      close: () => ui?.closeDrawer(),
      sync: () => ui?.runSync(),
      auto: () => ui?.onHostMessage(),
      runC1: () => ui?.runC1Now(),
    };
    console.info('[HQ] 宿主调教系统插件 C2+C3 已加载');
  } catch (error) {
    active = false;
    console.warn('[HQ] 插件初始化失败', error);
  }
}

function onDisable() {
  active = false;
  sessionEpoch += 1;
  for (const off of listeners.splice(0)) {
    try { off(); } catch {}
  }
  disposeUi();
  try { delete window.HQSystem; } catch {}
}

function onClean() {
  onDisable();
  try { store?.listeners?.clear?.(); } catch {}
  store = null;
  host = null;
}

export { onActivate, onDisable, onClean };
