'use strict';

/**
 * Описание протокола команд ZeroScript. Подробно — docs/PROTOCOL.md.
 * Здесь только проверка структуры, чтобы ошибки ловились до отправки в Studio.
 */

const ALLOWED_ACTIONS = {
  ping: { required: [], optional: [] },
  get_tree: { required: [], optional: ['path', 'depth'] },
  get: { required: ['path'], optional: ['properties'] },
  create: { required: ['parent', 'className'], optional: ['name', 'properties', 'children', 'source'] },
  set_properties: { required: ['path', 'properties'], optional: [] },
  delete: { required: ['path'], optional: [] },
  clone: { required: ['path'], optional: ['parent', 'name'] },
  get_source: { required: ['path'], optional: [] },
  set_source: { required: ['path', 'source'], optional: [] },
  select: { required: ['paths'], optional: [] },
};

const CLASS_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkTree(node, where, problems) {
  if (!isPlainObject(node)) {
    problems.push(`${where}: must be an object`);
    return;
  }
  if (typeof node.className !== 'string' || !CLASS_NAME_RE.test(node.className)) {
    problems.push(`${where}: className must be a valid Roblox class name, e.g. "Part"`);
  }
  if (node.name !== undefined && typeof node.name !== 'string') {
    problems.push(`${where}: name must be a string`);
  }
  if (node.properties !== undefined && !isPlainObject(node.properties)) {
    problems.push(`${where}: properties must be an object`);
  }
  if (node.source !== undefined && typeof node.source !== 'string') {
    problems.push(`${where}: source must be a string`);
  }
  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) {
      problems.push(`${where}: children must be an array`);
    } else {
      node.children.forEach((child, i) => checkTree(child, `${where}.children[${i}]`, problems));
    }
  }
}

/** Возвращает массив проблем. Пустой массив = команда корректна. */
function validateActions(actions) {
  const problems = [];
  actions.forEach((action, i) => {
    const where = `actions[${i}]`;
    if (!isPlainObject(action)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    const spec = ALLOWED_ACTIONS[action.action];
    if (!spec) {
      problems.push(`${where}: unknown action "${action.action}". Allowed: ${Object.keys(ALLOWED_ACTIONS).join(', ')}`);
      return;
    }
    for (const key of spec.required) {
      if (action[key] === undefined) problems.push(`${where}: "${action.action}" requires "${key}"`);
    }
    if (action.action === 'create') {
      checkTree({
        className: action.className,
        name: action.name,
        properties: action.properties,
        source: action.source,
        children: action.children,
      }, where, problems);
    }
    if (action.action === 'select' && !Array.isArray(action.paths)) {
      problems.push(`${where}: "paths" must be an array of strings`);
    }
    if (action.action === 'set_properties' && !isPlainObject(action.properties)) {
      problems.push(`${where}: "properties" must be an object`);
    }
    if (action.path !== undefined && typeof action.path !== 'string') {
      problems.push(`${where}: "path" must be a string like "Workspace/Baseplate"`);
    }
  });
  return problems;
}

module.exports = { ALLOWED_ACTIONS, validateActions };
