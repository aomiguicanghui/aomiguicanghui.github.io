(function(){
'use strict';

const CONTENT_BASE = 'content/';
const TOPICS_BASE  = CONTENT_BASE + 'topics/';
const V041_BASE    = CONTENT_BASE + 'v041/';
const DEFAULT_PAGE = 'index.htm';
// 大陆加速：0.4.1 新增内容（纯 ASCII 路径）优先走 jsDelivr CDN 镜像，失败自动回退原站；
// 旧站中文文件名页面与车卡器专用表格直接从原站读取，避免非 ASCII 路径在 CDN 上的编码/缓存问题。
const CDN_PREFIX  = 'https://cdn.jsdelivr.net/gh/aomiguicanghui/aomiguicanghui.github.io@main/';
const MAX_CDN_FAILS = 4;
let contentSource = ''; // ''=未测 'cdn'=CDN 可用 'local'=CDN 连续异常，固定原站
let cdnFailCount = 0;
const cdnSkipUrls = new Set();

function isAscii(s){ return /^[\x20-\x7e]+$/.test(s); }
function cdnUrl(rel){
  return CDN_PREFIX + rel.split('/').map(encodeURIComponent).join('/');
}
function localContentUrl(rel){
  return CONTENT_BASE + rel.split('/').map(encodeURIComponent).join('/');
}
async function fetchWithTimeout(url, ms){
  const ctrl = new AbortController();
  const t = setTimeout(()=>ctrl.abort(), ms);
  try{
    const res = await fetch(url, {signal:ctrl.signal});
    if(!res.ok) throw new Error('HTTP '+res.status);
    return res;
  } finally {
    clearTimeout(t);
  }
}
async function fetchContent(rel){
  // 兼容传入 'content/topics/xxx.htm' 或相对 content/ 的 'topics/xxx.htm'
  rel = normPath(rel).trim().replace(/^\/+/, '');
  if(rel.startsWith('content/')) rel = rel.slice('content/'.length);

  const canCdn = isAscii(rel) && contentSource !== 'local' && !cdnSkipUrls.has(rel);
  if(canCdn){
    try{
      const res = await fetchWithTimeout(cdnUrl('content/' + rel), 10000);
      contentSource = 'cdn';
      return res;
    }catch(e){
      cdnSkipUrls.add(rel);
      cdnFailCount++;
      if(cdnFailCount >= MAX_CDN_FAILS || !/^HTTP 4\d\d/.test(String(e && e.message))){
        contentSource = 'local';
      }
    }
  }
  return fetchWithTimeout(localContentUrl(rel), 20000);
}

const $  = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

const state = {
  treeReady: false,
  tocTree: [],
  // 标题索引（全站 8,327 条，含标题/路径/中英文别名关键词，轻量先载）
  titleDocs: [],
  titleReady: false,
  titlePromise: null,
  // 全文索引（按书目分片懒加载，加载后常驻内存）
  chunkList: [],
  manifestLoaded: false,
  manifestPromise: null,
  chunkLoadingPromise: null,
  fullDocs: [],
  fullLoaded: false,
  // 运行状态
  currentUrl: '',
  currentFile: '',
  lastQuery: '',
  navSeq: 0,
  searchSeq: 0,
  searchRenderTimer: null,
};

/* ============================ utils ============================ */
function normPath(p){ return String(p||'').replace(/\\/g,'/'); }
function normUrl(u){
  // 把 'phb0140.htm#s1' / 'topics//x.htm' / 'content/topics/x.htm' 统一为 'topics/xxx.htm[#frag]'
  u = normPath(u).trim();
  let hash = '';
  const hi = u.indexOf('#');
  if(hi !== -1){
    hash = u.slice(hi + 1);
    u = u.slice(0, hi);
  }
  u = u.replace(/^content\/topics\//i, 'topics/');
  u = u.replace(/^\/+/, '');
  if(!/^topics\//i.test(u)) u = 'topics/' + u.replace(/^topics\/*/i, '');
  u = u.replace(/^topics\/+/i, 'topics/');
  if(!u || u === 'topics/' || u === 'topics') u = 'topics/' + DEFAULT_PAGE;
  return hash ? u + '#' + hash : u;
}
function splitUrl(fullUrl){
  const u = normUrl(fullUrl);
  const hi = u.indexOf('#');
  if(hi === -1) return { file: u, anchor: '', full: u };
  return { file: u.slice(0, hi), anchor: u.slice(hi + 1), full: u };
}
function encodePath(p){
  return String(p||'').split('/').map(encodeURIComponent).join('/');
}
function makeHash(fullUrl){
  const { file, anchor } = splitUrl(fullUrl);
  return '#' + encodePath(file) + (anchor ? '%23' + encodeURIComponent(anchor) : '');
}
function parseLocationHash(){
  const raw = location.hash.replace(/^#/, '');
  if(!raw) return null;
  const parts = raw.split(/%23|#/i);
  let filePart = parts[0] || '';
  let anchorPart = parts.slice(1).join('%23');
  try{ filePart = decodeURIComponent(filePart); }catch(e){}
  try{ anchorPart = anchorPart ? decodeURIComponent(anchorPart) : ''; }catch(e){}
  if(!/^topics\//i.test(filePart)) return null;
  const full = normUrl(filePart + (anchorPart ? '#' + anchorPart : ''));
  return splitUrl(full);
}
function esc(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function escReg(s){ return String(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); }
function decodeSafe(s){
  try{ return decodeURIComponent(s); }catch(e){ return s; }
}
function debounce(fn, ms){ let t; return function(){ const a=arguments,c=this; clearTimeout(t); t=setTimeout(()=>fn.apply(c,a),ms); }; }
function tokenizeQuery(q){
  const cjkChunks = (q.match(/[\u3400-\u9fff]+/g) || []);
  const latWords  = q.split(/[^\u3400-\u9fff\w±./-]+/g).filter(Boolean);
  return { cjk: cjkChunks.join(''), cjkChunks, latWords };
}
function nextFrame(){
  return new Promise(resolve => setTimeout(resolve, 0));
}

/* =====================================================================
 * 1. TOC — 0.4.1 toc.json（懒渲染子节点），失败时回退旧 webhelpcontents.htm
 * ===================================================================== */
function isUsableEl(el){
  return el && el instanceof HTMLElement && !/^(script|style|noscript|meta|link)$/i.test(el.tagName);
}
function walkToc(els){
  const out = [];
  let i = 0;
  while(i < els.length){
    const el = els[i];
    if(!isUsableEl(el)){ i++; continue; }
    if(/^d\d+$/.test(el.id || '')){ i++; continue; }
    const a = $$('a[href]', el).find(a => a.getAttribute('href') !== '#') || null;
    let title='', url='';
    if(a && a.getAttribute('href') !== '#'){
      const sp = $('span', a);
      title = ((sp ? sp.textContent : a.textContent) || '').trim();
      url = normUrl(a.getAttribute('href') || '');
    }
    if(!title) title = (el.textContent || '').trim();
    if(/^loading table of contents/i.test(title)){ i++; continue; }
    const item = { title, url, children: [] };
    const nxt = i+1 < els.length ? els[i+1] : null;
    if(nxt && /^d\d+$/.test(nxt.id || '')){
      item.children = walkToc(Array.from(nxt.children).filter(isUsableEl));
      i += 2;
    } else {
      i += 1;
    }
    if(item.title || item.children.length) out.push(item);
  }
  return out;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function chevronIcon(){
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M8 5.5L12.5 10 8 14.5');
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.9');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(p);
  return svg;
}

function buildTocDom(tree, container){
  container.textContent = '';
  const convList = (nodes, parent) => {
    // 顶层分批插入避免一次性几千节点卡首屏（子节点首次展开时再生成）
    for(const node of nodes){
      parent.appendChild(buildRow(node));
    }
  };
  const buildRow = (node) => {
    const row = document.createElement('div');
    row.className = 'toc-item';
    const kids = node.children || [];
    const hasKids = kids.length > 0;
    let box = null;

    const ensureChildren = () => {
      if(box && !box.dataset.built){
        convList(kids, box);
        box.dataset.built = '1';
      }
    };
    const toggleBox = (forceOpen) => {
      if(!box) return;
      const willOpen = typeof forceOpen === 'boolean' ? forceOpen : !box.classList.contains('open');
      if(willOpen) ensureChildren();
      box.classList.toggle('open', willOpen);
      const b = row.querySelector(':scope > .toc-toggle');
      if(b){
        b.classList.toggle('open', willOpen);
        b.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      }
    };
    row._toggleToc = toggleBox;

    if(hasKids){
      const b = document.createElement('button');
      b.className = 'toc-toggle'; b.type = 'button';
      b.setAttribute('aria-label', '展开或收起'); b.setAttribute('aria-expanded', 'false');
      b.appendChild(chevronIcon());
      b.addEventListener('click', e=>{
        e.stopPropagation();
        toggleBox();
      });
      row.appendChild(b);
    } else {
      const pad = document.createElement('span');
      pad.className = 'toc-toggle pad';
      row.appendChild(pad);
    }

    const link = document.createElement('a');
    link.textContent = node.title;
    link.title = node.title;
    link.dataset.url = node.url || '';
    if(hasKids) link.classList.add('toc-folder');
    if(node.url){
      link.href = makeHash(node.url);
      link.addEventListener('click', e=>{
        e.preventDefault();
        closeNav();
        navigate(node.url);
      });
    } else {
      link.href = '#';
    }
    row.appendChild(link);

    if(hasKids){
      box = document.createElement('div');
      box.className = 'toc-children';
      row.appendChild(box);
    }
    return row;
  };
  convList(tree, container);
}

function renderToc(tree){
  const wrap = $('#tocTree');
  if(!wrap) return;
  state.tocTree = tree || [];
  buildTocDom(state.tocTree, wrap);
  state.treeReady = true;
  const header = $('#tocHeader');
  if(header && header.dataset.v041 !== '1'){
    header.textContent = '典籍目录 · 0.4.1';
    header.dataset.v041 = '1';
  }
}

async function loadToc(){
  try{
    const res = await fetchContent('v041/toc.json');
    const data = await res.json();
    if(!data || !Array.isArray(data.toc) || !data.toc.length) throw new Error('empty toc');
    renderToc(data.toc);
    if(state.currentUrl) markCurrentToc(state.currentUrl);
  }catch(e){
    console.warn('0.4.1 目录加载失败，尝试旧目录回退', e);
    try{
      const res = await fetchContent('webhelpcontents.htm');
      const txt = await res.text();
      const doc = new DOMParser().parseFromString(txt, 'text/html');
      if(!doc.body) throw new Error('no body');
      const tree = walkToc(Array.from(doc.body.children).filter(isUsableEl));
      renderToc(tree);
    }catch(e2){
      console.error('目录加载失败', e2);
      showTocError();
    }
  }
}

function showTocError(){
  const wrap = $('#tocTree');
  if(!wrap) return;
  wrap.textContent = '';
  const box = document.createElement('div');
  box.className = 'toc-error';
  const p = document.createElement('p');
  p.textContent = '目录加载失败';
  const hint = document.createElement('p');
  hint.className = 'small';
  hint.textContent = '可通过上方搜索直接检索内容。';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '重试';
  btn.addEventListener('click', ()=>{
    wrap.textContent = '正在展开目录…';
    loadToc();
  });
  box.appendChild(p);
  box.appendChild(hint);
  box.appendChild(btn);
  wrap.appendChild(box);
}

function markCurrentToc(url){
  if(!state.treeReady || !url) return;
  const { file, full } = splitUrl(url);
  const links = $$('#tocTree a[data-url]');
  let best = null;
  // 先找完整匹配（含锚点），再找文件路径匹配
  for(const a of links){
    if(a.dataset.url === full){ best = a; break; }
  }
  if(!best){
    for(const a of links){
      if(a.dataset.url && a.dataset.url.split('#')[0] === file){ best = a; break; }
    }
  }
  $$('#tocTree a.active').forEach(a=>a.classList.remove('active'));
  $$('#tocTree .toc-item.hl').forEach(r=>r.classList.remove('hl'));
  if(!best) return;

  best.classList.add('active');
  const hlRow = best.closest('.toc-item');
  if(hlRow) hlRow.classList.add('hl');

  // 沿祖先链展开目录树（懒加载容器会自动构建）
  let cur = best.closest('.toc-item');
  const chain = [];
  while(cur){
    chain.unshift(cur);
    const parentBox = cur.parentElement;
    cur = (parentBox && parentBox.classList.contains('toc-children')) ? parentBox.parentElement : null;
  }
  for(let i = 0; i < chain.length - 1; i++){
    if(chain[i]._toggleToc) chain[i]._toggleToc(true);
  }

  if(!isMobile()){
    const sb = $('#sidebar');
    if(sb){
      const sbRect = sb.getBoundingClientRect();
      const rRect = best.getBoundingClientRect();
      const delta = rRect.top - sbRect.top - sb.clientHeight / 2;
      sb.scrollTop = Math.max(0, sb.scrollTop + delta);
    }
  }
}
function isMobile(){ return window.innerWidth <= 860; }

/* =====================================================================
 * 2. Content viewer
 * ===================================================================== */
async function navigate(url, query, opts){
  opts = opts || {};
  if(!url) url = DEFAULT_PAGE;
  const { file, anchor, full } = splitUrl(url);

  state.currentUrl = full;
  if(!opts.keepQuery) state.lastQuery = (query || '').trim();
  else if(typeof query === 'string' && query.trim()) state.lastQuery = query.trim();

  const seq = ++state.navSeq;
  const h = makeHash(full);
  if(location.hash !== h){
    if(opts.fromHash){
      // 浏览器前进/后退触发的 hashchange，无需再写历史
    } else if(/^#topics\//i.test(location.hash)){
      history.pushState(null, '', h);
    } else {
      history.replaceState(null, '', h);
    }
  }

  const article = $('#article');
  const canReuseDom = state.currentFile === file
    && !article.querySelector('#contentLoading')
    && !article.querySelector('#loadError')
    && article.querySelector('.winchm-content')
    && !document.body.classList.contains('chargenOpen');
  if(canReuseDom){
    scrollView(anchor);
    markCurrentToc(full);
    return;
  }

  state.currentFile = '';
  article.innerHTML = '<div id="contentLoading">正在翻阅典籍…</div>';
  const relFile = file.replace(/^topics\//i, '');
  try{
    const res = await fetchContent('topics/' + relFile);
    const html = await res.text();
    if(seq !== state.navSeq) return;

    const doc = new DOMParser().parseFromString(html, 'text/html');
    sanitizeImported(doc);

    const v041Root = $('.v041', doc);
    let title = '';
    let content = null;
    let isV041 = !!v041Root;

    if(isV041){
      title = (v041Root.getAttribute('data-title') || ($('title', doc) || {}).textContent || '').trim();
      content = v041Root;
    } else {
      const titleNode = $('#winchm_template_title', doc);
      title = titleNode ? titleNode.textContent.trim()
                        : (($('title', doc)||{}).textContent || '').trim();
      content = $('#winchm_template_content', doc) || doc.body;
    }

    // 图片与链接路径处理
    $$('img', content).forEach(im => makeAbs(im, 'src'));
    $$('a[href]', content).forEach(a => {
      const href = (a.getAttribute('href')||'').trim();
      if(!href) return;
      if(/^https?:/i.test(href)){
        if(!/^https?:\/\/(aomiguicanghui\.github\.io|cdn\.jsdelivr\.net)\//i.test(href)){
          a.setAttribute('rel', 'noreferrer noopener');
          a.setAttribute('referrerpolicy', 'no-referrer');
        }
        return;
      }
      if(/^(mailto:|tel:|javascript:|data:)/i.test(href)) return;

      if(href.startsWith('#')){
        const anc = decodeSafe(href.slice(1));
        const targetFull = normUrl(file + '#' + anc);
        a.dataset.fullUrl = targetFull;
        a.setAttribute('href', makeHash(targetFull));
        return;
      }
      if(/\.(htm|html)(#.*)?$/i.test(href)){
        const targetFull = normUrl(href);
        a.dataset.fullUrl = targetFull;
        a.setAttribute('href', makeHash(targetFull));
      } else {
        addAbs(a, 'href');
      }
    });

    const frag = document.createDocumentFragment();
    const mastH1 = isV041 ? $('.mast h1', content) : null;
    if(mastH1){
      mastH1.id = 'docTitle';
    } else {
      const h1 = document.createElement('h1');
      h1.id = 'docTitle';
      h1.textContent = title;
      frag.appendChild(h1);
    }

    const box = document.createElement('div');
    box.className = 'winchm-content' + (isV041 ? ' v041-wrap' : '');
    if(isV041){
      // 英文名副标题移到主标题正下方
      const origEl = $('.doc-original', content);
      if(origEl && !mastH1){
        origEl.remove();
        frag.appendChild(origEl);
      }
    }
    const inner = document.createElement('div');
    inner.appendChild(content);
    box.appendChild(inner);
    frag.appendChild(box);

    article.textContent = '';
    article.appendChild(frag);

    state.currentFile = file;
    if(state.lastQuery) highlightTerms(article, state.lastQuery);
    markCurrentToc(full);
    scrollView(anchor);
  }catch(err){
    if(seq !== state.navSeq) return;
    state.currentFile = '';
    article.innerHTML = '<p id="loadError" style="padding:30px">无法加载「'+esc(state.currentUrl)+'」<br><small>该条目可能不在当前书库中。</small></p>';
    console.error(err);
  }
}

// 内容导入净化：内容源（本仓库/CDN 镜像）被篡改时的纵深防御
function sanitizeImported(root){
  $$('script,iframe,frame,frameset,object,embed,link,base,meta[http-equiv],style', root).forEach(el=>el.remove());
  $$('*', root).forEach(el=>{
    for(const attr of Array.from(el.attributes)){
      const n = attr.name.toLowerCase();
      if(n.startsWith('on')){ el.removeAttribute(attr.name); continue; }
      if((n === 'href' || n === 'src' || n === 'xlink:href' || n === 'srcset') &&
         /^\s*(javascript|data\s*:\s*text\/html)/i.test(attr.value)){
        el.removeAttribute(attr.name);
      }
    }
  });
  normalizeContentStyles(root);
}

function normalizeContentStyles(root){
  const DROP = /^(font-family|font-size|font|margin|margin-.*|padding|padding-.*|line-height|text-indent|text-autospace|layout-grid.*|mso-.*|tab-interval|letter-spacing|word-spacing)$/i;
  const parseRgb = s => {
    const m = String(s||'').match(/rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    return m ? [ +m[1], +m[2], +m[3] ] : null;
  };
  const isBlackish = c => c && c[0]<70 && c[1]<70 && c[2]<70;
  const isReddish  = c => c && c[0]>140 && c[1]<90 && c[2]<90;
  const isWhitish  = c => c && c[0]>238 && c[1]>238 && c[2]>238;

  $$('[style]', root).forEach(el=>{
    const st = el.style;
    const col = parseRgb(st.color);
    if(isBlackish(col) || isReddish(col)) st.removeProperty('color');
    const bg = parseRgb(st.backgroundColor);
    if(isWhitish(bg)) st.removeProperty('background-color');
    const inTable = !!el.closest('table');
    for(const prop of Array.from(st)){
      if(DROP.test(prop) || (inTable && /^border(-.*)?$/i.test(prop))) st.removeProperty(prop);
    }
    if(!st.length && el.getAttribute('style') !== null) el.removeAttribute('style');
  });
  $$('font', root).forEach(f=>{
    f.removeAttribute('face');
    f.removeAttribute('size');
    const c = f.getAttribute('color');
    if(c){
      f.removeAttribute('color');
      const rgb = parseRgb(c);
      const named = String(c).trim().toLowerCase();
      if(named === 'red' || isReddish(rgb) || named === 'black' || isBlackish(rgb) || isWhitish(rgb)){
        /* 交给主题文字色 */
      } else {
        f.style.setProperty('color', c);
      }
    }
  });
}

function makeAbs(el, attr){
  const v = el.getAttribute(attr);
  if(!v) return;
  if(/^(#|https?:|data:|javascript:|mailto:|tel:|\/)/i.test(v)) return;
  const target = v.replace(/^\.\/+/, '').replace(/^topics\/+/, '');
  el.setAttribute(attr, resolveTopicRel(target));
}
function addAbs(el, attr){ makeAbs(el, attr); }
function resolveTopicRel(rel){
  if(contentSource === 'cdn' && isAscii(rel)) return cdnUrl('content/topics/' + rel);
  return TOPICS_BASE + rel.split('/').map(encodeURIComponent).join('/');
}

function findAnchorEl(root, anchor){
  if(!anchor) return null;
  const escFn = window.CSS && CSS.escape ? s => CSS.escape(s) : s => s.replace(/(["\\])/g, '\\$1');
  const idSel = '#' + escFn(anchor);
  try{
    const byId = root.querySelector(idSel);
    if(byId) return byId;
  }catch(e){}
  const named = $$('[name]', root).find(el => el.getAttribute('name') === anchor);
  return named || null;
}

function flashAnchor(el){
  if(!el) return;
  // 空锚点（<a id="..."></a>）本身没有高度，把高亮打在它后面的实际内容上
  let target = el;
  if(!el.textContent.trim()){
    target = el.nextElementSibling || el.parentElement || el;
  }
  target.classList.remove('v041-flash');
  // 强制重排以便重复跳转同一锚点时动画重新触发
  void target.offsetWidth;
  target.classList.add('v041-flash');
  setTimeout(()=>{ target.classList.remove('v041-flash'); }, 2400);
}

function scrollView(anchor){
  const c = $('#content');
  if(!c){ window.scrollTo(0,0); return; }
  if(anchor){
    const article = $('#article');
    const target = findAnchorEl(article, anchor);
    if(target){
      // 先重置滚动位置再测量，保证 getBoundingClientRect 计算准确
      c.scrollTop = 0;
      const scRect = c.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const top = c.scrollTop + (tRect.top - scRect.top) - 20;
      c.scrollTop = Math.max(0, top);
      flashAnchor(target);
      return;
    }
  }
  window.scrollTo(0,0);
  c.scrollTop = 0;
}

/* =====================================================================
 * 3. Highlight
 * ===================================================================== */
function highlightTerms(root, query){
  if(!root || !query) return;
  const { cjkChunks, latWords } = tokenizeQuery(query);
  const words = cjkChunks.concat(latWords).filter(w=>w.length>0);
  if(!words.length) return;
  const wordsLower = words.map(w=>w.toLowerCase());
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n){
      const p = n.parentElement;
      if(!p || /^(script|style|h1|mark)$/i.test(p.tagName)) return NodeFilter.FILTER_REJECT;
      if(p.closest && p.closest('mark')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const nodes=[]; let n;
  while((n=walker.nextNode())) nodes.push(n);
  for(const node of nodes){
    const txt = node.nodeValue;
    if(!txt) continue;
    const low = txt.toLowerCase();
    let bestLen=0, bi=-1;
    for(let wi=0; wi<words.length; wi++){
      const idx = low.indexOf(wordsLower[wi]);
      if(idx!==-1 && (bi===-1 || idx<bi)){ bi=idx; bestLen=words[wi].length; }
    }
    if(bi === -1) continue;
    const be = bi + bestLen;
    const frag = document.createDocumentFragment();
    if(bi>0) frag.appendChild(document.createTextNode(txt.slice(0,bi)));
    const mk = document.createElement('mark');
    mk.textContent = txt.slice(bi,be);
    frag.appendChild(mk);
    if(be<txt.length) frag.appendChild(document.createTextNode(txt.slice(be)));
    node.parentNode.replaceChild(frag, node);
  }
}

/* =====================================================================
 * 4. Search index — 标题元数据秒载 + 全文分片懒加载
 * ===================================================================== */
async function loadSearchManifest(){
  if(state.manifestLoaded) return;
  if(state.manifestPromise) return state.manifestPromise;
  state.manifestPromise = (async ()=>{
    const res = await fetchContent('v041/search-manifest.json');
    const data = await res.json();
    state.chunkList = (data.chunks || []).map(c => ({
      file: c.file, label: c.label || '', count: c.count || 0,
      bytes: c.bytes || 0, loaded: false, loading: null, docs: null,
    }));
    state.manifestLoaded = true;
  })().catch(e=>{
    state.manifestPromise = null;
    throw e;
  });
  return state.manifestPromise;
}

async function ensureTitleIndex(){
  if(state.titleReady) return;
  if(state.titlePromise) return state.titlePromise;
  state.titlePromise = (async ()=>{
    await loadSearchManifest();
    const res = await fetchContent('v041/titles.json');
    const arr = await res.json();
    state.titleDocs = arr.map(r => ({
      title: r[0] || '', url: r[1] || '', crumb: r[2] || '', keys: r[3] || '', text: '',
    }));
    state.titleReady = true;
  })().catch(e=>{
    state.titlePromise = null;
    throw e;
  });
  return state.titlePromise;
}

function loadChunkAt(idx){
  const ch = state.chunkList[idx];
  if(!ch) return Promise.resolve();
  if(ch.loaded) return Promise.resolve();
  if(ch.loading) return ch.loading;
  ch.loading = fetchContent('v041/' + ch.file)
    .then(res => res.json())
    .then(arr => {
      const docs = new Array(arr.length);
      for(let i=0;i<arr.length;i++){
        const r = arr[i];
        docs[i] = { title: r[0]||'', url: r[1]||'', crumb: r[2]||'', keys: r[3]||'', text: r[4]||'' };
      }
      ch.docs = docs;
      ch.loaded = true;
      rebuildFullDocs();
      return docs;
    })
    .catch(e => {
      console.warn('分片加载失败（重试时将重拉）', ch.file, e);
      ch.loading = null;
      throw e;
    });
  return ch.loading;
}

function rebuildFullDocs(){
  const total = [];
  for(const ch of state.chunkList){
    if(ch.loaded && ch.docs) for(const d of ch.docs) total.push(d);
  }
  state.fullDocs = total;
  state.fullLoaded = state.chunkList.length > 0 && state.chunkList.every(c => c.loaded);
}

function ensureFullIndexLoading(){
  if(state.fullLoaded || state.chunkLoadingPromise) return state.chunkLoadingPromise || Promise.resolve();
  state.chunkLoadingPromise = loadSearchManifest().then(async ()=>{
    const indices = state.chunkList.map((_, i) => i);
    let cursor = 0;
    const CONCURRENCY = 4;
    async function worker(){
      while(cursor < indices.length){
        const myIdx = cursor++;
        const idx = indices[myIdx];
        try{ await loadChunkAt(idx); }catch(e){ /* 单分片失败不阻塞其它分片 */ }
        // 让出主线程，避免解析大 JSON 时阻塞输入
        await nextFrame();
      }
    }
    await Promise.all(Array.from({length: CONCURRENCY}, ()=>worker()));
  }).finally(()=>{
    state.chunkLoadingPromise = null;
  });
  return state.chunkLoadingPromise;
}

// 标题/别名/路径匹配的轻量打分
function scoreTitleDoc(d, ctx, titleOnly){
  const { q, qRe, cjk, cjkRe, latWords, latRes } = ctx;
  const title = d.title || '';
  const keys  = d.keys || '';
  const crumb = d.crumb || '';

  let directScore = 0;
  let crumbScore = 0;

  if(q){
    qRe.lastIndex = 0;
    if(qRe.test(title)) directScore += 1200;
    qRe.lastIndex = 0;
    if(keys && qRe.test(keys)) directScore += 420;
  }
  if(cjk){
    if(title.indexOf(cjk) !== -1){
      directScore += 900;
    } else if(cjk.length >= 3){
      let hits = 0;
      const pairs = cjk.length - 1;
      for(let i=0;i<pairs;i++){
        if(title.indexOf(cjk.substr(i,2)) !== -1) hits++;
      }
      if(hits >= 2) directScore += Math.round(hits / pairs * 240);
    }
    if(crumb.indexOf(cjk) !== -1) crumbScore += 100;
  }
  for(let i=0;i<latWords.length;i++){
    const w = latWords[i];
    if(title.toLowerCase().indexOf(w.toLowerCase()) !== -1) directScore += 380;
    else if(keys.toLowerCase().indexOf(w.toLowerCase()) !== -1) directScore += 140;
    if(crumb.toLowerCase().indexOf(w.toLowerCase()) !== -1) crumbScore += 35;
  }

  if(titleOnly) return directScore > 0 ? directScore + crumbScore : 0;
  return directScore + crumbScore;
}

// 全文打分（在 scoreTitleDoc 基础上叠加正文命中）
function scoreFullDoc(d, ctx){
  const base = scoreTitleDoc(d, ctx, false);
  const { q, cjk, latWords } = ctx;
  const text = d.text || '';
  if(!text) return base;

  let textScore = 0;
  if(q && text.indexOf(q) !== -1){
    let idx = 0, cnt = 0;
    while(cnt < 12 && (idx = text.indexOf(q, idx)) !== -1){ cnt++; idx += q.length || 1; }
    textScore += cnt * 200;
  } else if(cjk){
    const lowerText = cjk.length > 1 ? text : text;
    if(cjk.length >= 2 && lowerText.indexOf(cjk) !== -1){
      let idx = 0, cnt = 0;
      while(cnt < 12 && (idx = lowerText.indexOf(cjk, idx)) !== -1){ cnt++; idx += cjk.length; }
      textScore += cnt * 200;
    } else if(cjk.length >= 3){
      let hits = 0;
      const pairs = cjk.length - 1;
      for(let i=0;i<pairs;i++){
        if(text.indexOf(cjk.substr(i,2)) !== -1) hits++;
      }
      const need = Math.max(2, Math.ceil(pairs * 0.6));
      if(hits >= need) textScore += hits * 28;
    } else if(cjk.length === 1){
      if(text.indexOf(cjk) !== -1) textScore += 70;
    }
  }
  for(const w of latWords){
    let low = text.toLowerCase(), wl = w.toLowerCase();
    let idx = low.indexOf(wl);
    if(idx !== -1){
      let cnt = 0;
      while(idx !== -1 && cnt < 15){
        cnt++;
        idx = low.indexOf(wl, idx + wl.length || idx + 1);
      }
      textScore += cnt * 45;
    }
  }
  return base + textScore;
}

function makeSearchCtx(query){
  const q = query.trim();
  const { cjk, latWords } = tokenizeQuery(q);
  return {
    q, cjk, latWords,
    qRe: new RegExp(escReg(q), 'i'),
    cjkRe: cjk ? new RegExp(escReg(cjk), 'g') : null,
    latRes: latWords.map(w => new RegExp(escReg(w), 'gi')),
  };
}

// 异步分批扫描文档，避免全库扫描卡住 UI；支持通过 seq 取消过期搜索
async function searchDocsAsync(docs, ctx, scorer, seq, maxKeep){
  maxKeep = maxKeep || 200; // 多留一些再排序截断
  const out = [];
  const BATCH = 1200;
  for(let i=0;i<docs.length;i++){
    if(seq !== state.searchSeq) return null;
    const d = docs[i];
    const score = scorer(d, ctx);
    if(score > 0) out.push({score, d});
    if((i+1) % BATCH === 0 && i+1 < docs.length) await nextFrame();
  }
  out.sort((a,b)=>b.score-a.score);
  return out.slice(0, Math.max(120, maxKeep)).map(x => x.d);
}

/* =====================================================================
 * 5. Search UI
 * ===================================================================== */
function snipAround(text, start, len, width){
  const s = Math.max(0, start-width);
  const e = Math.min(text.length, start+len+width);
  return (s>0?'…':'') + text.slice(s,e).replace(/[ \t]+/g,' ').trim() + (e<text.length?'…':'');
}
function snippetFrom(text, query, width){
  width = width || 70;
  const q = (query||'').trim();
  if(!text) return '';
  if(q && text.indexOf(q)!==-1) return snipAround(text, text.indexOf(q), q.length, width);
  const { cjkChunks, latWords } = tokenizeQuery(q);
  let best=-1, bl=0;
  for(const w of cjkChunks.concat(latWords)){
    const i = text.indexOf(w);
    if(i!==-1 && (best===-1 || i<best)){ best=i; bl=w.length; }
  }
  if(best===-1) return text.slice(0, width*2).replace(/\s+/g,' ').trim();
  return snipAround(text, best, bl, width);
}
function mark(text, query){
  const { cjkChunks, latWords } = tokenizeQuery(query);
  const words = cjkChunks.concat(latWords).filter(Boolean);
  if(!words.length) return esc(text);
  let s = esc(text);
  for(const w of words){
    s = s.replace(new RegExp(escReg(w),'gi'), m => '<mark>'+m+'</mark>');
  }
  return s;
}

function renderResults(results, query, statusText, elapsedText){
  const panel = $('#searchResults');
  const list  = $('#searchResultsList');
  const count = $('#searchResultsCount');
  const time  = $('#searchResultsTime');

  list.textContent = '';
  if(!results.length){
    const li = document.createElement('li');
    li.textContent = statusText && !/找到|完成/.test(statusText) ? statusText : '没有找到匹配结果';
    if(statusText && /后台|检索/.test(statusText)) li.textContent = '标题暂未命中，正在检索正文…';
    list.appendChild(li);
  } else {
    for(const r of results){
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = makeHash(r.url);
      const title = document.createElement('div');
      title.className = 'searchTitle';
      title.innerHTML = mark(r.title, query);
      const crumb = document.createElement('div');
      crumb.className = 'searchCrumb';
      crumb.textContent = r.crumb;
      const snipText = r.text || (r.keys && r.keys !== r.title ? r.keys : '');
      if(snipText){
        const snip = document.createElement('div');
        snip.className = 'searchSnippet';
        snip.innerHTML = mark(snippetFrom(snipText, query), query);
        a.appendChild(title); a.appendChild(crumb); a.appendChild(snip);
      } else {
        a.appendChild(title); a.appendChild(crumb);
      }
      a.addEventListener('click', e=>{
        e.preventDefault();
        closeNav();
        closeSearch();
        navigate(r.url, query, {keepQuery:true});
      });
      li.appendChild(a);
      list.appendChild(li);
    }
  }
  count.textContent = (results.length ? (results.length >= 120 ? '120+' : results.length) + ' 条结果' : '0 条结果') + (statusText ? ' · ' + statusText : '');
  time.textContent = elapsedText || '';
  panel.dataset.query = query;
  panel.removeAttribute('hidden');
}

async function runSearch(){
  const input = $('#searchInput');
  const panel = $('#searchResults');
  const count = $('#searchResultsCount');
  const time  = $('#searchResultsTime');
  const query = input.value;
  const seq = ++state.searchSeq;
  if(state.searchRenderTimer){
    clearTimeout(state.searchRenderTimer);
    state.searchRenderTimer = null;
  }
  if(!query.trim()){
    panel.setAttribute('hidden','');
    return;
  }

  panel.removeAttribute('hidden');
  if(!state.titleReady){
    count.textContent = '正在加载检索目录…';
    time.textContent = '';
    try{
      await ensureTitleIndex();
    }catch(e){
      if(seq === state.searchSeq) count.textContent = '检索目录加载失败，请检查网络后重试';
      return;
    }
    if(seq !== state.searchSeq || input.value !== query) return;
  }

  const titleOnly = $('#titleOnly').checked;
  const ctx = makeSearchCtx(query);
  const t0 = performance.now();

  if(titleOnly){
    const results = await searchDocsAsync(state.titleDocs, ctx, (d,c)=>scoreTitleDoc(d,c,true), seq, 120);
    if(!results || seq !== state.searchSeq || input.value !== query || $('#titleOnly').checked !== titleOnly) return;
    const elapsed = Math.round(performance.now()-t0);
    renderResults(results, query, '仅标题 · 全库 ' + state.titleDocs.length + ' 条目', elapsed + ' ms');
    return;
  }

  // 全文模式：1) 立即用标题/别名索引给出第一批结果；2) 用已缓存的全文分片搜；3) 后台补齐未加载分片并增量刷新
  let shownCount = 0;
  const scheduleRefresh = (statusLabel) => {
    if(seq !== state.searchSeq) return;
    if(state.searchRenderTimer) clearTimeout(state.searchRenderTimer);
    state.searchRenderTimer = setTimeout(()=>{
      state.searchRenderTimer = null;
      if(seq !== state.searchSeq || input.value !== query || $('#titleOnly').checked !== titleOnly) return;
      executeFullPass(statusLabel);
    }, 40);
  };

  async function executeFullPass(statusLabel){
    const ts = performance.now();
    const fullHits = await searchDocsAsync(state.fullDocs, ctx, scoreFullDoc, seq, 160);
    if(!fullHits || seq !== state.searchSeq || input.value !== query || $('#titleOnly').checked !== titleOnly) return;

    let merged = fullHits.slice();
    if(!state.fullLoaded){
      // 全文分片尚未全部就绪时，用标题/别名高分命中补充即时反馈
      const scoredTitles = [];
      for(const d of state.titleDocs){
        const s = scoreTitleDoc(d, ctx, false);
        if(s >= 500) scoredTitles.push({score: s, d});
      }
      scoredTitles.sort((a,b)=>b.score-a.score);
      const seen = new Map();
      for(const r of merged) seen.set(r.url, r);
      for(const item of scoredTitles){
        if(seen.has(item.d.url)) continue;
        merged.push(item.d);
        seen.set(item.d.url, item.d);
        if(merged.length >= 160) break;
      }
    }
    merged = merged.slice(0, 120);
    shownCount = merged.length;
    const loadedChunks = state.chunkList.filter(c=>c.loaded).length;
    const totalChunks = state.chunkList.length;
    const done = state.fullLoaded;
    const label = done
      ? (statusLabel || ('全文已检索 ' + state.titleDocs.length + ' 条目'))
      : (statusLabel || ('已搜全文分片 ' + loadedChunks + '/' + totalChunks + '，后台补全中…'));
    const elapsed = Math.round(performance.now()-ts);
    renderResults(merged, query, label, elapsed + ' ms');
  }

  await executeFullPass(state.fullLoaded ? '' : '正在准备全文索引…');
  if(seq !== state.searchSeq) return;

  if(!state.fullLoaded){
    ensureFullIndexLoading().then(()=>{
      if(seq === state.searchSeq && input.value === query && !$('#titleOnly').checked){
        executeFullPass('');
      }
    });
  }
}

/* =====================================================================
 * 6. Wiring / Theme
 * ===================================================================== */
function closeNav(){ document.body.classList.remove('navOpen'); }
function closeSearch(){ $('#searchResults').setAttribute('hidden',''); }

const THEMES = ['parchment','elven','arcane','dungeon','dragon'];
function applyTheme(key){
  if(!THEMES.includes(key)) key = 'parchment';
  document.documentElement.dataset.theme = key;
  try{ localStorage.setItem('adnd-theme', key); }catch(e){}
  $$('#themeMenu [data-key]').forEach(o=>o.classList.toggle('is-active', o.dataset.key === key));
}
function initTheme(){
  let saved = 'parchment';
  try{ saved = localStorage.getItem('adnd-theme') || 'parchment'; }catch(e){}
  applyTheme(saved);
  $('#themeBtn').addEventListener('click', e=>{
    e.stopPropagation();
    const menu = $('#themeMenu');
    menu.hidden = !menu.hidden;
  });
  $$('#themeMenu [data-key]').forEach(o=>{
    o.addEventListener('click', ()=>{
      applyTheme(o.dataset.key);
      $('#themeMenu').hidden = true;
    });
  });
  document.addEventListener('click', e=>{
    if(!e.target.closest('#themeWrap')) $('#themeMenu').hidden = true;
  });
}

window.ADND_APP = window.ADND_APP || {};
window.ADND_APP.fetchContent = fetchContent;
window.ADND_APP.navigate = navigate;
window.ADND_APP.setChargenActive = function(on){
  if(on) closeSearch();
  document.body.classList.toggle('chargenOpen', !!on);
};

function init(){
  const input = $('#searchInput');
  const titleOnly = $('#titleOnly');

  loadToc();
  initTheme();

  // 空闲时预取标题索引（0.82 MB），让第一次全文搜索也能秒出标题结果；不强抢首屏带宽
  const prefetchIdle = ()=>{
    ensureTitleIndex().catch(()=>{});
  };
  if('requestIdleCallback' in window) requestIdleCallback(prefetchIdle, {timeout:3000});
  else setTimeout(prefetchIdle, 1200);

  // 事件委托处理正文内链（含跨页锚点与同页锚点）
  $('#article').addEventListener('click', e=>{
    if(e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest ? e.target.closest('a') : null;
    if(!a || !$('#article').contains(a)) return;
    const full = a.dataset.fullUrl;
    if(!full) return;
    e.preventDefault();
    closeNav();
    navigate(full, state.lastQuery, {keepQuery: !!state.lastQuery});
  });

  const onHashChange = ()=>{
    const parsed = parseLocationHash();
    const target = parsed ? parsed.full : normUrl(DEFAULT_PAGE);
    if(target !== state.currentUrl){
      navigate(target, state.lastQuery, {fromHash:true, keepQuery:true});
    } else if(parsed && parsed.anchor){
      scrollView(parsed.anchor);
    }
  };
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onHashChange);

  const initial = parseLocationHash();
  if(initial) navigate(initial.full, '', {fromHash:true});
  else navigate(DEFAULT_PAGE, '');

  // 品牌名点击回到首页
  const brand = $('#topbar .brand');
  if(brand){
    brand.addEventListener('click', e=>{
      e.preventDefault();
      closeNav();
      navigate(DEFAULT_PAGE);
    });
  }

  $('#menuBtn').addEventListener('click', ()=>{
    document.body.classList.toggle('navOpen');
  });
  $('#sidebarBackdrop').addEventListener('click', closeNav);

  // 返回顶部
  const backTop = $('#backTop');
  const contentEl = $('#content');
  contentEl.addEventListener('scroll', ()=>{
    backTop.classList.toggle('show', contentEl.scrollTop > 400);
  }, {passive:true});
  backTop.addEventListener('click', ()=>{
    contentEl.scrollTo({top:0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
  });

  input.addEventListener('input', debounce(runSearch, 120));
  input.addEventListener('keydown', e=>{
    if(e.key === 'Enter'){
      const first = $('#searchResultsList a');
      if(first){ e.preventDefault(); first.click(); }
    }
    if(e.key === 'Escape') closeSearch();
  });
  titleOnly.addEventListener('change', ()=>{ if(input.value.trim()) runSearch(); });
  document.addEventListener('click', e=>{
    if(!e.target.closest('#searchBox') && !e.target.closest('#searchResults')) closeSearch();
  });
  document.addEventListener('keydown', e=>{
    if(e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
    input.focus();
    input.select();
  });

  const narrow = matchMedia('(max-width:600px)');
  const syncPlaceholder = ()=>{
    input.placeholder = narrow.matches ? '搜索' : '搜索法术、规则、术语…';
  };
  syncPlaceholder();
  if(narrow.addEventListener) narrow.addEventListener('change', syncPlaceholder);
  else if(narrow.addListener) narrow.addListener(syncPlaceholder);
}

if(document.readyState === 'loading'){
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

})();
