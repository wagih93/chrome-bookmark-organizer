// Minimal in-memory implementation of the chrome.bookmarks / storage surface
// used by lib/chrome-bookmarks.js. It enforces Chrome's "index out of bounds"
// rule so the fallback paths are exercised for real.
export function createFakeChrome({ otherBookmarksTitle = "Other bookmarks", includeOtherRoot = true } = {}) {
  let nextId = 100;
  const nodes = new Map();
  const storage = {};
  const failOn = { move: new Set() };

  const siblings = (parentId) => [...nodes.values()]
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => left.index - right.index);
  const reindex = (parentId) => siblings(parentId).forEach((node, index) => { node.index = index; });
  const publicNode = (node) => ({ ...node });
  const insert = (parentId, index, node) => {
    const count = siblings(parentId).length;
    if (index !== undefined && (index < 0 || index > count)) {
      throw new Error("Index out of bounds.");
    }
    const position = index ?? count;
    siblings(parentId).filter((sibling) => sibling.index >= position).forEach((sibling) => { sibling.index += 1; });
    node.parentId = parentId;
    node.index = position;
    nodes.set(node.id, node);
    reindex(parentId);
    return node;
  };
  const buildTree = (id) => {
    const node = nodes.get(id);
    const children = siblings(id);
    return { ...publicNode(node), ...(node.url ? {} : { children: children.map((child) => buildTree(child.id)) }) };
  };

  nodes.set("0", { id: "0", title: "", index: 0 });
  nodes.set("1", { id: "1", parentId: "0", title: "Bookmarks bar", index: 0 });
  if (includeOtherRoot) {
    nodes.set("2", { id: "2", parentId: "0", title: otherBookmarksTitle, index: 1 });
  }

  const chromeApi = {
    bookmarks: {
      async getTree() { return [buildTree("0")]; },
      async get(id) {
        if (!nodes.has(id)) { throw new Error("Can't find bookmark for id."); }
        return [publicNode(nodes.get(id))];
      },
      async getChildren(parentId) { return siblings(parentId).map(publicNode); },
      async create({ parentId, index, title, url }) {
        const node = { id: String(nextId += 1), title, ...(url ? { url } : {}) };
        return publicNode(insert(parentId, index, node));
      },
      async move(id, { parentId, index }) {
        if (failOn.move.has(id)) { throw new Error("Move rejected."); }
        const node = nodes.get(id);
        if (!node) { throw new Error("Can't find bookmark for id."); }
        const oldParent = node.parentId;
        const target = parentId ?? oldParent;
        nodes.delete(id);
        reindex(oldParent);
        try {
          insert(target, index, node);
        } catch (error) {
          insert(oldParent, node.index, node);
          throw error;
        }
        return publicNode(node);
      },
      async update(id, changes) {
        const node = nodes.get(id);
        if (!node) { throw new Error("Can't find bookmark for id."); }
        Object.assign(node, changes);
        return publicNode(node);
      },
      async remove(id) {
        const node = nodes.get(id);
        nodes.delete(id);
        reindex(node.parentId);
      }
    },
    storage: {
      local: {
        async get(key) { return { [key]: storage[key] }; },
        async set(values) { Object.assign(storage, structuredClone(values)); },
        async remove(key) { delete storage[key]; }
      }
    }
  };

  const addBookmark = (parentId, title, url) => {
    const node = { id: String(nextId += 1), title, url };
    insert(parentId, undefined, node);
    return publicNode(node);
  };
  const addFolder = (parentId, title) => {
    const node = { id: String(nextId += 1), title };
    insert(parentId, undefined, node);
    return publicNode(node);
  };

  return { chromeApi, nodes, storage, siblings, addBookmark, addFolder, failOn };
}
