function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTimestamp(epochMs) {
  const date = new Date(Number(epochMs) || Date.now());
  return Math.floor(date.getTime() / 1000);
}

function walkBookmarks(nodes, callback) {
  for (const node of nodes ?? []) {
    callback(node);
    if (Array.isArray(node.children)) {
      walkBookmarks(node.children, callback);
    }
  }
}

export function toJson(tree) {
  return JSON.stringify(tree, null, 2);
}

export function toNetscapeHtml(tree) {
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">",
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>"
  ];

  function renderNode(node, depth) {
    const indent = "    ".repeat(depth);
    if (node.url) {
      lines.push(
        `${indent}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${formatTimestamp(node.dateAdded)}">${escapeHtml(node.title || "(untitled)")}</A>`
      );
      return;
    }
    if (node.id === "0") {
      for (const child of node.children ?? []) {
        renderNode(child, depth);
      }
      return;
    }
    lines.push(`${indent}<DT><H3>${escapeHtml(node.title || "Folder")}</H3>`);
    lines.push(`${indent}<DL><p>`);
    for (const child of node.children ?? []) {
      renderNode(child, depth + 1);
    }
    lines.push(`${indent}</DL><p>`);
  }

  walkBookmarks(tree, () => {});
  for (const root of tree ?? []) {
    renderNode(root, 1);
  }
  lines.push("</DL><p>");
  return lines.join("\n");
}
