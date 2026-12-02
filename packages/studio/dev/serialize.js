// ブロック表示（.blk）の DOM を、比べられる文字にする（snap-blocks.ts が page.evaluate で流す）。blk の番号は blkN にそろえる

(() => {
  const norm = (s) => s.replace(/blk\d+-/g, "blkN-");
  const walk = (n, depth) => {
    const pad = "  ".repeat(depth);
    if (n.nodeType === 3) return [`${pad}#text ${JSON.stringify(n.nodeValue)}`];
    if (n.nodeType === 8) return [`${pad}#comment ${JSON.stringify(n.nodeValue)}`];
    if (!(n instanceof Element)) return [];
    if (n.classList.contains("cm-editor")) return [`${pad}<cm-editor/>`];
    const attrs = [...n.attributes].map((a) => `${a.name}=${JSON.stringify(norm(a.value))}`).sort();
    const extra = [];
    if (n instanceof HTMLElement) {
      extra.push(`hidden:${n.hidden}`);
      if (n.draggable) extra.push("draggable:true");
      if (n instanceof HTMLInputElement) extra.push(`value:${JSON.stringify(n.value)}`, `spellcheck:${n.spellcheck}`);
    }
    return [`${pad}<${n.tagName.toLowerCase()} ${attrs.join(" ")} {${extra.join(",")}}>`, ...[...n.childNodes].flatMap((c) => walk(c, depth + 1))];
  };
  return walk(document.querySelector(".blk"), 0).join("\n");
})()