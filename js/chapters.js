/**
 * ChaptersManager — PDF Index & Chapters Extraction Engine
 * Bookmarks first, then numbered headings, then contents pages + font sizes.
 */

const ChaptersManager = (() => {
  let allChapters = [];
  let currentChapters = [];
  let pageTexts = [];
  const AI_CHAPTER_ENDPOINT = "https://oriva-psi.vercel.app/api/chapters";

  function esc(s) {
    if (!s) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- Text extraction: every page, keeping font size and position ---
  async function getPageLines(pg) {
    const tc = await pg.getTextContent();
    const height = pg.view ? pg.view[3] - pg.view[1] : 842;
    const base = pg.view ? pg.view[1] : 0;
    const rows = new Map();
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const x = it.transform[4];
      const y = Math.round(it.transform[5] / 3) * 3;
      if (!rows.has(y)) rows.set(y, []);
      const row = rows.get(y);
      // shadow/outline headings draw the same text twice
      if (row.some((o) => o.str === it.str && Math.abs(o.x - x) < 3)) continue;
      row.push({
        x,
        w: it.width || 0,
        str: it.str,
        size: Math.abs(it.transform[3]) || it.height || 10,
      });
    }
    return [...rows.keys()]
      .sort((a, b) => b - a)
      .map((y) => {
        let text = "",
          end = null,
          size = 0;
        for (const i of rows.get(y).sort((a, b) => a.x - b.x)) {
          if (end !== null && i.x - end > i.size * 0.2) text += " ";
          text += i.str;
          end = i.x + i.w;
          size = Math.max(size, i.size);
        }
        const rel = (y - base) / height;
        return {
          text: text.replace(/\s+/g, " ").trim(),
          size,
          y,
          margin: rel > 0.92 || rel < 0.08,
        };
      });
  }

  async function extractText(pdfDoc) {
    pageTexts = [];
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      try {
        const lines = await getPageLines(await pdfDoc.getPage(i));
        pageTexts.push({
          page: i,
          lines,
          text: lines.map((l) => l.text).join("\n"),
        });
      } catch (err) {
        console.warn(`Text extraction error on page ${i}:`, err);
      }
    }
    return pageTexts;
  }

  const norm = (s) =>
    (s || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
      .trim();

  function locatePrintedPage(printed, title) {
    const titleNorm = norm(title);
    if (titleNorm) {
      const match = pageTexts.find((p) =>
        norm(p.lines.map((l) => l.text).join(" ")).includes(titleNorm),
      );
      if (match) return match.page;
    }
    const pageNumber = Number(printed);
    if (Number.isFinite(pageNumber) && pageNumber > 0) {
      return Math.min(pageTexts.length, pageNumber);
    }
    return 1;
  }

  function bodySize() {
    const count = new Map();
    for (const p of pageTexts)
      for (const l of p.lines) {
        const s = Math.round(l.size * 2) / 2;
        count.set(s, (count.get(s) || 0) + l.text.length);
      }
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
  }

  // Running headers/footers: the same margin text on 3+ pages
  function stripHeaders() {
    const key = (l) => norm(l.text.replace(/\d+/g, ""));
    const count = new Map();
    for (const p of pageTexts)
      for (const k of new Set(p.lines.filter((l) => l.margin).map(key)))
        count.set(k, (count.get(k) || 0) + 1);
    for (const p of pageTexts)
      p.lines = p.lines.filter((l) => !(l.margin && count.get(key(l)) >= 3));
  }

  // --- Contents pages ---
  function readContents() {
    const re =
      /^(?:(?:chapter|unit)\s*)?(?:(\d{1,2})(?![.\d]\d)\s*[.):]?\s*)?(\p{L}.*?)[\s.…·]+(\d{1,4})(?:\s*[-–]\s*\d{1,4})?$/iu;
    const pages = new Set(),
      entries = [];
    let started = false;
    for (const p of pageTexts.slice(0, 30)) {
      const hits = p.lines.map((l) => l.text.match(re)).filter(Boolean);
      const header = p.lines.some((l) =>
        /^(table of )?contents$|^index$|^विषय[- ]?सूची$/i.test(l.text),
      );
      if (
        header ||
        (hits.length >= (started ? 3 : 5) && hits.length > p.lines.length * 0.4)
      ) {
        started = true;
        pages.add(p.page);
        for (const m of hits)
          entries.push({
            num: m[1] ? +m[1] : null,
            title: m[2].trim(),
            printed: +m[3],
          });
      } else if (started) break;
    }
    return { pages, entries };
  }

  // --- Clickable contents: each link already knows its target page ---
  async function readLinks(pdfDoc) {
    const entries = [],
      pages = new Set(),
      seen = new Set();
    for (const p of pageTexts.slice(0, 30)) {
      let links = [];
      try {
        const annots = await (await pdfDoc.getPage(p.page)).getAnnotations();
        links = annots
          .filter((a) => a.subtype === "Link" && a.dest)
          .sort((a, b) => b.rect[3] - a.rect[3]);
      } catch (e) {
        /* no links on this page */
      }
      // contents = several links; the block ends at the first page without them
      if (links.length < (pages.size ? 2 : 5)) {
        if (pages.size) break;
        continue;
      }
      pages.add(p.page);
      for (const a of links) {
        try {
          const d =
            typeof a.dest === "string"
              ? await pdfDoc.getDestination(a.dest)
              : a.dest;
          const page =
            (typeof d[0] === "number"
              ? d[0]
              : await pdfDoc.getPageIndex(d[0])) + 1;
          const title = p.lines
            .filter((l) => l.y >= a.rect[1] - 3 && l.y <= a.rect[3])
            .map((l) => l.text)
            .join(" ")
            .replace(/[\s.…·]+\d*$/, "");
          if (page > p.page && title.length > 2 && !seen.has(page)) {
            seen.add(page);
            entries.push({ title, page });
          }
        } catch (e) {
          /* broken link */
        }
      }
    }
    return { entries: entries.sort((a, b) => a.page - b.page), pages };
  }

  // Subtopics = text a little bigger than the body, inside each chapter
  function addSubtopics(chapters, body) {
    chapters.forEach((c, i) => {
      const end = chapters[i + 1]?.page || pageTexts.length + 1;
      const seen = new Set([norm(c.title.replace(/^\d+\.\s*/, ""))]);
      for (const p of pageTexts.slice(c.page - 1, end - 1))
        for (const l of p.lines) {
          const k = norm(l.text);
          if (
            !l.margin &&
            l.size > body * 1.08 &&
            l.size < body * 1.5 &&
            l.text.length > 3 &&
            l.text.length < 80 &&
            /\p{L}{3}/u.test(l.text) &&
            !/^part\s/i.test(l.text) &&
            !seen.has(k)
          ) {
            seen.add(k);
            c.children.push({ title: l.text, page: p.page });
          }
        }
    });
    return chapters;
  }

  // --- Numbered headings in the body (1.1, 1.1.1) ---
  function numberedHeadings(body, skip) {
    const re = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?\.?\s*(\p{L}.{1,90})$/u;
    const found = new Map();
    for (const p of pageTexts) {
      if (skip.has(p.page)) continue;
      for (const l of p.lines) {
        const m = l.text.match(re);
        if (!m || +m[1] === 0 || /[.?,;=]$/.test(l.text)) continue;
        const caps = m[4] === m[4].toUpperCase() && /[A-Z]{3}/.test(m[4]);
        if (!(l.size > body * 1.07 || (caps && l.size >= body * 0.95)))
          continue;
        const id = [m[1], m[2], m[3]].filter(Boolean).join(".");
        if (!found.has(id))
          found.set(id, {
            chapter: +m[1],
            title: `${id} ${m[4]}`,
            page: p.page,
          });
      }
    }
    return [...found.values()];
  }

  // Largest text on a page = likely chapter title
  function bigTitle(p, body) {
    const big = p.lines.filter(
      (l) =>
        !l.margin &&
        l.size > body * 1.3 &&
        /\p{L}{3}/u.test(l.text) &&
        !/^(chapter|unit)\b[\s\d.]*$/i.test(l.text) &&
        !/^\d+\./.test(l.text),
    );
    if (!big.length) return null;
    const max = Math.max(...big.map((l) => l.size));
    return big
      .filter((l) => l.size > max * 0.9)
      .map((l) => l.text)
      .join(" ")
      .slice(0, 120);
  }

  // PDF page for each contents entry: find the title, then apply the usual offset
  function locate(entries, body, skip) {
    const last = Math.max(0, ...skip);
    const hits = entries.map(
      (e) =>
        pageTexts.find(
          (p) =>
            p.page > last &&
            norm(
              p.lines
                .filter((l) => l.size > body * 1.15)
                .map((l) => l.text)
                .join(" "),
            ).includes(norm(e.title)),
        )?.page,
    );
    const offs = hits
      .map((h, i) => (h ? h - entries[i].printed : null))
      .filter((v) => v !== null)
      .sort((a, b) => a - b);
    const off = offs.length ? offs[Math.floor(offs.length / 2)] : last;
    return entries.map((e, i) => ({
      ...e,
      page: hits[i] || Math.max(1, Math.min(pageTexts.length, e.printed + off)),
    }));
  }

  function fromNumbering(subs, toc, body) {
    const chapters = [];
    let prevPage = 0;
    for (const n of [...new Set(subs.map((s) => s.chapter))].sort(
      (a, b) => a - b,
    )) {
      const children = subs.filter((s) => s.chapter === n);
      const first = Math.min(...children.map((c) => c.page));
      // walk back to the chapter's opening page
      let start = first,
        title = null;
      for (let p = first; p > Math.max(prevPage, first - 8); p--) {
        const pg = pageTexts[p - 1];
        const t = pg && bigTitle(pg, body);
        if (t) {
          start = p;
          title = t;
          break;
        }
      }
      const listed = toc.find((e) => e.num === n);
      title = listed?.title || title;
      chapters.push({
        title: title ? `${n}. ${title}` : `Chapter ${n}`,
        page: start,
        children: children.map(({ title, page }) => ({ title, page })),
      });
      prevPage = Math.max(...children.map((c) => c.page));
    }
    return chapters;
  }

  // Books without numbered sections: chapters from contents/large titles, subtopics from bigger text
  function fromLayout(toc, body, skip) {
    let chapters = toc.map((e) => ({
      title: e.num ? `${e.num}. ${e.title}` : e.title,
      page: e.page,
      children: [],
    }));
    if (!chapters.length) {
      for (const p of pageTexts) {
        const t = p.lines.some((l) => l.size > body * 1.5) && bigTitle(p, body);
        if (t && !skip.has(p.page))
          chapters.push({ title: t, page: p.page, children: [] });
      }
    }
    chapters.sort((a, b) => a.page - b.page);
    return addSubtopics(chapters, body);
  }

  // --- Chapter Detection ---
  async function parseOutline(pdfDoc, ol) {
    const pageOf = async (item) => {
      try {
        let d = item.dest;
        if (typeof d === "string") d = await pdfDoc.getDestination(d);
        return d ? (await pdfDoc.getPageIndex(d[0])) + 1 : null;
      } catch (e) {
        return null;
      }
    };
    const res = [];
    for (const item of ol) {
      const page = await pageOf(item);
      if (!page) continue;
      const children = [];
      const walk = async (items) => {
        for (const sub of items || []) {
          const p = await pageOf(sub);
          if (p) children.push({ title: sub.title, page: p });
          await walk(sub.items);
        }
      };
      await walk(item.items);
      res.push({ title: item.title, page, children });
    }
    return res;
  }

  async function detectChapters(pdfDoc) {
    if (pageTexts.length !== pdfDoc.numPages) await extractText(pdfDoc);
    stripHeaders();
    const body = bodySize();
    const { pages, entries } = readContents();
    const toc = locate(entries, body, pages);
    const subs = numberedHeadings(body, pages);

    let links;
    let result = [],
      label = "○ Scan",
      type = "scan";
    try {
      const ol = await pdfDoc.getOutline();
      if (ol) result = await parseOutline(pdfDoc, ol);
    } catch (e) {
      console.warn("Outline extraction failed:", e);
    }
    // trust bookmarks only if they look like real chapters
    if (result.length >= 2 && new Set(result.map((c) => c.page)).size > 1) {
      label = "● Built-in";
      type = "outline";
      result.forEach((c, i) => {
        const end = result[i + 1]?.page || pdfDoc.numPages + 1;
        if (!c.children.length)
          c.children = subs
            .filter((s) => s.page >= c.page && s.page < end)
            .map(({ title, page }) => ({ title, page }));
      });
    } else if ((links = await readLinks(pdfDoc)).entries.length >= 3) {
      label = "● TOC";
      type = "outline";
      result = links.entries.map((e) => ({ ...e, children: [] }));
      const mine = numberedHeadings(body, links.pages);
      if (mine.length)
        result.forEach((c, i) => {
          const end = result[i + 1]?.page || pdfDoc.numPages + 1;
          c.children = mine
            .filter((h) => h.page >= c.page && h.page < end)
            .map(({ title, page }) => ({ title, page }));
        });
      else addSubtopics(result, body);
    } else if (subs.length >= 2) {
      result = fromNumbering(subs, toc, body);
    } else {
      result = fromLayout(toc, body, pages);
      if (toc.length) {
        label = "● TOC";
        type = "outline";
      }
    }

    if (AI_CHAPTER_ENDPOINT && result.length < 2) {
      try {
        const text = pageTexts
          .map(
            (p) => `[page ${p.page}] ${p.lines.map((l) => l.text).join("\n")}`,
          )
          .join("\n")
          .slice(0, 60000);
        const response = await fetch(AI_CHAPTER_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const data = await response.json();
        if (!response.ok)
          throw new Error(
            data.error || `AI request failed (${response.status})`,
          );
        if (Array.isArray(data.chapters) && data.chapters.length) {
          result = data.chapters
            .map((chapter) => ({
              title: String(chapter.title || "").trim(),
              page: locatePrintedPage(chapter.printed, chapter.title),
              children: (chapter.children || [])
                .map((child) => ({
                  title: String(child.title || "").trim(),
                  page: locatePrintedPage(child.printed, child.title),
                }))
                .filter((child) => child.title),
            }))
            .filter((chapter) => chapter.title);
          label = "● AI";
          type = "outline";
        }
      } catch (error) {
        console.warn("Oriva AI extraction failed:", error);
      }
    }

    console.log(`Oriva extraction v3: ${type}; ${result.length} chapters`);
    setBadge(type, label);
    allChapters = result;
    currentChapters = [...result];
    return result;
  }

  // --- Chapter UI Rendering & Navigation ---
  function setBadge(type, label) {
    const b = document.getElementById("srcTag");
    if (b) {
      b.className = `src-tag src-${type}`;
      b.textContent = label;
      b.style.display = "inline-block";
    }
    const rb = document.getElementById("rBadge");
    if (rb) {
      rb.textContent = label;
      rb.style.display = "inline-block";
    }
  }

  function renderChList(list) {
    const el = document.getElementById("chScroll");
    if (!el) return;
    if (!list || !list.length) {
      el.innerHTML = '<div class="no-ch">No chapters detected.</div>';
      return;
    }

    el.innerHTML = list
      .map((ch, i) => {
        const subs = (ch.children || [])
          .map(
            (s) => `
        <div class="ci-sub-item" onclick="event.stopPropagation(); ReaderManager.goPage(${s.page})">
          <span style="opacity:.35;font-size:.6rem">↳</span>
          <span style="flex:1;overflow:hidden;text-overflow:ellipsis">${esc(s.title)}</span>
          <span style="color:var(--txt3);margin-left:3px;font-size:.62rem">p.${s.page}</span>
        </div>
      `,
          )
          .join("");

        return `
        <div class="ch-item" id="chi${i}" data-page="${ch.page}" onclick="ReaderManager.goPage(${ch.page})">
          <span class="ci-num">${i + 1}</span>
          <div class="ci-body">
            <div class="ci-title" title="${esc(ch.title)}">${esc(ch.title)}</div>
            <div class="ci-pg">Page ${ch.page}</div>
            ${subs ? `<div class="ci-sub">${subs}</div>` : ""}
          </div>
        </div>
      `;
      })
      .join("");

    const cnt = document.getElementById("chCnt");
    if (cnt) cnt.textContent = `${list.length} found`;
  }

  function filterCh(q) {
    const query = (q || "").toLowerCase().trim();
    currentChapters = query
      ? allChapters.filter(
          (c) =>
            c.title.toLowerCase().includes(query) ||
            (c.children || []).some((s) =>
              s.title.toLowerCase().includes(query),
            ),
        )
      : [...allChapters];
    renderChList(currentChapters);
  }

  function hlChapter(page) {
    let activeIdx = -1;
    for (let i = 0; i < allChapters.length; i++) {
      if (allChapters[i].page <= page) activeIdx = i;
    }

    document.querySelectorAll(".ch-item").forEach((item, idx) => {
      const isCur = idx === activeIdx;
      item.classList.toggle("cur", isCur);
      if (isCur) {
        item.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });

    const curCh = allChapters[activeIdx];
    const curChName = curCh ? curCh.title : "Chapter";
    const cshCurCh = document.getElementById("cshCurCh");
    if (cshCurCh) cshCurCh.textContent = curChName;

    return curChName;
  }

  function setChapters(chs) {
    allChapters = chs || [];
    currentChapters = [...allChapters];
    renderChList(currentChapters);
  }

  function getChapters() {
    return allChapters;
  }

  return {
    extractText,
    detectChapters,
    parseOutline,
    renderChList,
    filterCh,
    hlChapter,
    setChapters,
    getChapters,
    setBadge,
  };
})();
