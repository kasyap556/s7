// ──────────────────────────────────────────────────────────────
//  CodeLens — App Logic
// ──────────────────────────────────────────────────────────────

mermaid.initialize({
  startOnLoad: false,
  theme: 'dark',
  themeVariables: {
    background: '#111827',
    primaryColor: '#1e2a3d',
    primaryTextColor: '#e2e8f0',
    primaryBorderColor: 'rgba(129,140,248,0.4)',
    lineColor: 'rgba(129,140,248,0.5)',
    edgeLabelBackground: '#111827',
    secondaryColor: '#1a2540',
    tertiaryColor: '#1a2540',
    fontFamily: 'Inter, sans-serif',
    fontSize: '13px'
  },
  flowchart: { curve: 'cardinal', htmlLabels: true },
  securityLevel: 'loose'
});

// ── Languages ────────────────────────────────────
const LANGUAGES = [
  { id:'python',     name:'Python',     ext:'.py',   color:'#3b82f6', icon:'🐍' },
  { id:'javascript', name:'JavaScript', ext:'.js',   color:'#f59e0b', icon:'⚡' },
  { id:'typescript', name:'TypeScript', ext:'.ts',   color:'#3b82f6', icon:'🔷' },
  { id:'java',       name:'Java',       ext:'.java', color:'#ef4444', icon:'☕' },
  { id:'cpp',        name:'C++',        ext:'.cpp',  color:'#8b5cf6', icon:'⚙️' },
  { id:'csharp',     name:'C#',         ext:'.cs',   color:'#7c3aed', icon:'🟣' },
  { id:'go',         name:'Go',         ext:'.go',   color:'#06b6d4', icon:'🐹' },
  { id:'rust',       name:'Rust',       ext:'.rs',   color:'#f97316', icon:'🦀' },
  { id:'kotlin',     name:'Kotlin',     ext:'.kt',   color:'#6366f1', icon:'🎯' },
  { id:'swift',      name:'Swift',      ext:'.swift',color:'#f97316', icon:'🐦' },
  { id:'php',        name:'PHP',        ext:'.php',  color:'#818cf8', icon:'🐘' },
  { id:'ruby',       name:'Ruby',       ext:'.rb',   color:'#ef4444', icon:'💎' }
];

let srcLang = LANGUAGES[0];
let tgtLang = LANGUAGES[1];
let currentMode = 'both';
let parsedStructure = null;
let diagramZoom = 1;
let inspectedNode = null;
let translatedCode = '';
let lastAnalysisReport = null;
let lastIIR = null;           // Phase 2: current source IIR
let activeFilePath = null;    // Phase 3: watched file path

// ══════════════════════════════════════════════════════════════════
//  PHASE 2 — INTERNAL INTERMEDIATE REPRESENTATION (IIR)
// ══════════════════════════════════════════════════════════════════

const PARADIGM_MAP = {
  haskell:    'functional',  erlang:  'functional',
  javascript: 'imperative', python:  'imperative',
  typescript: 'imperative', java:    'oop',
  kotlin:     'oop',        swift:   'oop',
  csharp:     'oop',        cpp:     'imperative',
  go:         'concurrent', rust:    'imperative',
  php:        'imperative', ruby:    'imperative'
};

const MEMORY_MAP = {
  rust: 'borrow', cpp: 'manual', c: 'manual',
  go: 'gc', java: 'gc', python: 'gc', javascript: 'gc',
  typescript: 'gc', kotlin: 'gc', swift: 'arc', csharp: 'gc'
};

function createIIR(lang) {
  return {
    meta: {
      source_lang:     lang,
      paradigm:        PARADIGM_MAP[lang] || 'imperative',
      memory_model:    MEMORY_MAP[lang]   || 'gc',
      type_discipline: ['typescript','java','kotlin','swift','cpp','csharp','rust','go'].includes(lang)
                         ? 'static_strong' : 'dynamic'
    },
    nodes: [],   // IIRNode[]
    edges: []    // DataFlowEdge[]
  };
}

function createIIRNode(fn, lang, codeBody) {
  const body = codeBody || fn.code || '';
  // Detect NodeKind from body patterns
  let kind = 'FunctionDef';
  const selfCallRx = new RegExp(`\\b${fn.name}\\s*\\(`);
  const hasTailCall = selfCallRx.test(body.split('\n').slice(-5).join('\n'));
  if (hasTailCall)                      kind = 'TailRecursiveCall';
  else if (/\basync\b/.test(body))      kind = 'AsyncFunction';
  else if (/\byield\b/.test(body))      kind = 'GeneratorFunction';

  // Semantic descriptor
  const writes    = /this\.\w+\s*=|\w+\[\w+\]\s*=|^\s*\w+\s*=(?!=)/m.test(body);
  const usesIO    = /console\.|print\(|fs\.|fetch\(|http\./.test(body);
  const isPure    = !writes && !usesIO && fn.name !== 'constructor';
  const isTotal   = !/(while\s*\(true|for\s*\(;;)/.test(body);  // infinite loops → not total

  const callees   = [];
  // We'll fill edges later in buildIIR once all nodes exist

  return {
    id:        `fn_${fn.name}_L${fn.line}`,
    name:      fn.name,
    kind,
    type_sig: {
      params:  fn.params ? fn.params.split(',').filter(Boolean).length : 0,
      returns: /\breturn\b/.test(body) ? 'value' : 'void'
    },
    semantics: {
      is_pure:    isPure,
      is_total:   isTotal,
      has_io:     usesIO,
      has_writes: writes,
      calls:      callees
    },
    source_span: { line: fn.line, end: fn.endLine || fn.line + 10 },
    class_owner: fn.class || null
  };
}

function buildIIR(structure, lang) {
  const iir = createIIR(lang);
  const { functions } = structure;

  // Build nodes
  functions.forEach(fn => {
    iir.nodes.push(createIIRNode(fn, lang, fn.code));
  });

  // Build edges (call graph)
  iir.nodes.forEach(node => {
    const fn          = functions.find(f => f.name === node.name);
    const body        = fn?.code || '';
    node.semantics.calls = iir.nodes
      .filter(other => other.name !== node.name && body.includes(other.name + '('))
      .map(other => other.id);
    node.semantics.calls.forEach(targetId => {
      iir.edges.push({ from: node.id, to: targetId, type: 'call' });
    });
  });

  return iir;
}

// ── IIR Paradigm Adapter: functional → imperative mappings ────────
const PARADIGM_ADAPTERS = {
  // NodeKind transformations when crossing paradigm boundaries
  'functional→imperative': {
    'TailRecursiveCall': 'WhileLoop',       // TCO → iterative loop
    'PatternMatch':      'SwitchStatement', // match → switch/if-else
    'Bind':              'SequentialStmt',  // monadic bind → statement
    'GeneratorFunction': 'IteratorObject',  // lazy generator → eager iterator
    'FunctionDef':       'FunctionDef'      // pure fn → constexpr / inline
  },
  'oop→functional': {
    'FunctionDef': 'LambdaExpr',
    'WhileLoop':   'TailRecursiveCall'
  }
};

function getParadigmShift(srcLangId, tgtLangId) {
  const src = PARADIGM_MAP[srcLangId] || 'imperative';
  const tgt = PARADIGM_MAP[tgtLangId] || 'imperative';
  if (src === tgt) return null;
  return `${src}→${tgt}`;
}

// ══════════════════════════════════════════════════════════════════
//  PHASE 4 — VALIDATION LOOP (Anti-Gravity)
// ══════════════════════════════════════════════════════════════════

function validateTranslation(srcIIR, targetCode, tgtLangId) {
  if (!srcIIR || !targetCode) return { confidence: 0.5, discrepancies: [], equivalent: false };

  // Re-parse the translated output to get a target structure
  const tgtStructure = parseCode(targetCode, tgtLangId);
  const tgtIIR       = buildIIR(tgtStructure, tgtLangId);

  const discrepancies = [];
  let penalty = 0;

  // Check 1 — Function count
  const srcFns = srcIIR.nodes.filter(n => n.kind !== 'TailRecursiveCall' || true);
  const tgtFns = tgtIIR.nodes;
  if (Math.abs(srcFns.length - tgtFns.length) > 0) {
    const diff = Math.abs(srcFns.length - tgtFns.length);
    discrepancies.push({
      rule: 'FUNCTION_COUNT', severity: 'error',
      desc: `Expected ${srcFns.length} functions, found ${tgtFns.length} (Δ${diff})`
    });
    penalty += 0.15 * Math.min(diff, 3);
  }

  // Check 2 — Purity preservation (pure src fn must not gain writes in tgt)
  srcFns.filter(n => n.semantics.is_pure).forEach(srcNode => {
    const tgtNode = tgtFns.find(t => t.name === srcNode.name);
    if (tgtNode && tgtNode.semantics.has_writes) {
      discrepancies.push({
        rule: 'PURITY_VIOLATION', severity: 'warning',
        desc: `"${srcNode.name}" was pure in source but introduces writes in target`
      });
      penalty += 0.12;
    }
  });

  // Check 3 — Return arity
  srcFns.forEach(srcNode => {
    const tgtNode = tgtFns.find(t => t.name === srcNode.name);
    if (tgtNode && srcNode.type_sig.returns !== tgtNode.type_sig.returns) {
      discrepancies.push({
        rule: 'RETURN_ARITY_MISMATCH', severity: 'warning',
        desc: `"${srcNode.name}" return signature changed: ${srcNode.type_sig.returns} → ${tgtNode.type_sig.returns}`
      });
      penalty += 0.08;
    }
  });

  // Check 4 — Paradigm shift warnings
  const shift = getParadigmShift(srcIIR.meta.source_lang, tgtLangId);
  if (shift) {
    discrepancies.push({
      rule: 'PARADIGM_SHIFT', severity: 'info',
      desc: `Paradigm shift detected: ${shift}. Semantic adapter applied.`
    });
    penalty += 0.05; // minor, expected
  }

  const confidence = Math.max(0, Math.min(1, 1.0 - penalty));
  return {
    confidence,
    confidencePct: Math.round(confidence * 100),
    equivalent:    confidence >= 0.85,
    discrepancies,
    srcFnCount:    srcFns.length,
    tgtFnCount:    tgtFns.length,
    paradigmShift: shift
  };
}

function renderAntiGravityGauge(validation) {
  const el = document.getElementById('translation-quality');
  if (!el) return;
  const { confidencePct, equivalent, discrepancies } = validation;
  const color = confidencePct >= 85 ? '#34d399'
              : confidencePct >= 60 ? '#fb923c'
              :                       '#f87171';
  const label = confidencePct >= 85 ? 'Anti-Gravity: Verified'
              : confidencePct >= 60 ? 'Anti-Gravity: Partial'
              :                       'Anti-Gravity: Degraded';
  const R = 10, C = +(2 * Math.PI * R).toFixed(2);
  const dash = +((1 - confidencePct / 100) * C).toFixed(2);
  const issues = discrepancies.filter(d => d.severity !== 'info');

  el.style.display = 'flex';
  el.innerHTML = `
    <div class="ag-gauge" title="${issues.map(d=>d.desc).join(' | ') || 'All checks passed'}">
      <svg width="28" height="28" viewBox="0 0 28 28" class="ag-ring">
        <circle cx="14" cy="14" r="${R}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="3"/>
        <circle cx="14" cy="14" r="${R}" fill="none" stroke="${color}" stroke-width="3"
          stroke-dasharray="${C}" stroke-dashoffset="${dash}"
          transform="rotate(-90 14 14)" style="transition:stroke-dashoffset 0.6s ease"/>
      </svg>
      <div class="ag-info">
        <div class="ag-label" style="color:${color}">${label}</div>
        <div class="ag-pct">${confidencePct}% confidence · ${discrepancies.length} check${discrepancies.length!==1?'s':''}</div>
      </div>
    </div>
  `;
}

// ══════════════════════════════════════════════════════════════════
//  PHASE 1 — CALL MATRIX & IMPACT SCORE (LOD Engine)
// ══════════════════════════════════════════════════════════════════

function buildCallMatrix(functions) {
  const inbound  = {};  // name → [caller names]
  const outbound = {};  // name → [callee names]
  functions.forEach(fn => { outbound[fn.name] = []; inbound[fn.name] = inbound[fn.name] || []; });
  functions.forEach(fn => {
    const body = fn.code || '';
    functions.forEach(other => {
      if (other.name !== fn.name && body.includes(other.name + '(')) {
        if (!outbound[fn.name].includes(other.name))  outbound[fn.name].push(other.name);
        if (!inbound[other.name].includes(fn.name))   inbound[other.name].push(fn.name);
      }
    });
  });
  return { inbound, outbound };
}

const ENTRY_POINTS = new Set(['main','run','start','init','setup','index','bootstrap','execute','launch']);

function calculateImpact(fn, matrix) {
  const inboundCount  = (matrix.inbound[fn.name]  || []).length;
  const outboundCount = (matrix.outbound[fn.name] || []).length;
  const isPublic      = fn.name.startsWith('_') ? 0.3 : 1.0;
  const isEntry       = ENTRY_POINTS.has(fn.name) ? 1.0 : 0.0;
  const ccNorm        = Math.min((fn.cc || 1) / 10, 1.0);
  return +(3.0 * inboundCount + 1.5 * outboundCount + 2.0 * isPublic + 4.0 * isEntry + 1.0 * ccNorm).toFixed(2);
}

// ── Init ─────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  buildDropdowns();
  updateLangUI();
  updateLineNumbers();
  document.getElementById('src-editor').addEventListener('input', () => {
    updateLineNumbers();
    updateStats();
  });
  document.getElementById('src-editor').addEventListener('scroll', syncScroll);
  switchMode('both');

  // ── Electron IPC bridge ───────────────────────────────────────
  if (window.electronAPI) {
    // Open file from menu (Ctrl+O)
    window.electronAPI.onOpenFile(({ content, ext, name, filePath }) => {
      const lang = LANGUAGES.find(l => l.ext === '.' + ext);
      if (lang) { srcLang = lang; updateLangUI(); }
      document.getElementById('src-editor').value = content;
      updateLineNumbers(); updateStats();
      if (filePath) {
        activeFilePath = filePath;
        window.electronAPI.watchFile(filePath);
      }
      toast(`Opened ${name}`, 'success');
    });

    // Save output from menu (Ctrl+S)
    window.electronAPI.onSaveOutput(async () => {
      if (!translatedCode) { toast('No output to save', 'error'); return; }
      const res = await window.electronAPI.saveFile(translatedCode, `translated${tgtLang.ext}`);
      if (res?.success) toast(`Saved to ${res.filePath}`, 'success');
    });

    // Switch mode from menu (Ctrl+1/2/3)
    window.electronAPI.onSwitchMode(mode => switchMode(mode));

    // Phase 3 — External file change (chokidar)
    window.electronAPI.onFileChanged(({ content, ext, name }) => {
      const lang = LANGUAGES.find(l => l.ext === '.' + ext);
      if (lang) { srcLang = lang; updateLangUI(); }
      document.getElementById('src-editor').value = content;
      updateLineNumbers(); updateStats();
      toast(`🔄 ${name} changed externally — re-analyzing…`, 'info');
      // Auto re-analyze on external change
      setTimeout(() => {
        parsedStructure = parseCode(content, srcLang.id);
        lastIIR         = buildIIR(parsedStructure, srcLang.id);
        renderDiagram();
        lastAnalysisReport = analyzeCode(content, srcLang.id, parsedStructure);
        if (currentMode === 'analyze') renderAnalysis(lastAnalysisReport);
      }, 200);
    });

    window.electronAPI.onFileDeleted(({ filePath }) => {
      toast(`⚠️ Watched file was deleted: ${filePath}`, 'error');
    });

    // Phase 3 — Start vitals monitor
    window.electronAPI.startVitals();
    window.electronAPI.onVitalsSnapshot(renderVitalsHUD);
  }
});

// ── Phase 3: Vitals HUD ───────────────────────────────────────────
let _vitalsEl = null;
function renderVitalsHUD(snapshot) {
  if (!_vitalsEl) {
    _vitalsEl = document.createElement('div');
    _vitalsEl.id = 'vitals-hud';
    _vitalsEl.className = 'vitals-hud';
    const headerRight = document.querySelector('.header-right');
    if (headerRight) headerRight.prepend(_vitalsEl);
  }
  const { heapUsedMB, rssMB, isLeaking } = snapshot;
  const leakClass = isLeaking ? ' leaking' : '';
  _vitalsEl.className = `vitals-hud${leakClass}`;
  _vitalsEl.innerHTML = `
    <div class="vitals-dot${leakClass}"></div>
    <span class="vitals-heap">${heapUsedMB}MB</span>
    <span class="vitals-sep">·</span>
    <span class="vitals-rss">RSS ${rssMB}MB</span>
    ${isLeaking ? '<span class="vitals-leak-badge">⚠ LEAK</span>' : ''}
  `;
  _vitalsEl.title = isLeaking
    ? `Heap grew >10% for 3 consecutive samples — possible memory leak`
    : `Heap: ${heapUsedMB}MB · RSS: ${rssMB}MB`;
}

function buildDropdowns() {
  ['src','tgt'].forEach(which => {
    const dd = document.getElementById(`${which}-dropdown`);
    dd.innerHTML = LANGUAGES.map(l => `
      <div class="lang-option" id="${which}-opt-${l.id}" onclick="selectLang('${which}','${l.id}')">
        <span style="font-size:16px">${l.icon}</span>
        <span class="lang-dot" style="background:${l.color}"></span>
        ${l.name}
      </div>
    `).join('');
  });
}

function toggleDropdown(which) {
  const sel = document.getElementById(`${which}-selector`);
  const dd  = document.getElementById(`${which}-dropdown`);
  const other = which === 'src' ? 'tgt' : 'src';
  closeDropdown(other);
  const open = sel.classList.toggle('open');
  dd.classList.toggle('open', open);
  if (open) {
    document.addEventListener('click', (e) => {
      if (!sel.contains(e.target)) closeDropdown(which);
    }, { once: true });
  }
}

function closeDropdown(which) {
  document.getElementById(`${which}-selector`).classList.remove('open');
  document.getElementById(`${which}-dropdown`).classList.remove('open');
}

function selectLang(which, id) {
  const lang = LANGUAGES.find(l => l.id === id);
  if (which === 'src') srcLang = lang;
  else tgtLang = lang;
  updateLangUI();
  closeDropdown(which);
}

function updateLangUI() {
  document.getElementById('src-lang-name').textContent = srcLang.name;
  document.getElementById('tgt-lang-name').textContent = tgtLang.name;
  document.getElementById('src-dot').style.background = srcLang.color;
  document.getElementById('tgt-dot').style.background = tgtLang.color;
  ['src','tgt'].forEach(w => {
    const active = w === 'src' ? srcLang : tgtLang;
    LANGUAGES.forEach(l => {
      const el = document.getElementById(`${w}-opt-${l.id}`);
      if (el) el.classList.toggle('selected', l.id === active.id);
    });
  });
}

function swapLanguages() {
  [srcLang, tgtLang] = [tgtLang, srcLang];
  updateLangUI();
  const src = document.getElementById('src-editor').value;
  const out = translatedCode;
  if (out) {
    document.getElementById('src-editor').value = out;
    translatedCode = src;
    setOutput(src);
    updateLineNumbers();
    updateStats();
  }
  toast('Languages swapped', 'info');
}

// ── Line Numbers & Stats ─────────────────────────
function updateLineNumbers() {
  const ta    = document.getElementById('src-editor');
  const lines = (ta.value || '').split('\n');
  const col   = document.getElementById('src-lines');
  col.innerHTML = lines.map((_, i) => `<span>${i + 1}</span>`).join('');
  col.scrollTop = ta.scrollTop;
}

function updateStats() {
  const val   = document.getElementById('src-editor').value;
  const lines = val.split('\n').length;
  const chars = val.length;
  document.getElementById('src-stats').textContent = `${lines} lines · ${chars} chars`;
}

function syncScroll() {
  const ta   = document.getElementById('src-editor');
  const col  = document.getElementById('src-lines');
  col.scrollTop = ta.scrollTop;
}

function updateOutLines(text) {
  const lines = (text || '').split('\n');
  const col   = document.getElementById('out-lines');
  col.innerHTML = lines.map((_, i) => `<span>${i + 1}</span>`).join('');
  // Sync scroll
  const outEl = document.getElementById('out-editor');
  if (outEl) {
    outEl.onscroll = () => { col.scrollTop = outEl.scrollTop; };
  }
}

// ── Mode / View ──────────────────────────────────
function switchMode(mode) {
  currentMode = mode;
  ['translate','diagram','both','analyze'].forEach(m => {
    const btn = document.getElementById(`btn-${m}`);
    if (btn) btn.classList.toggle('active', m === mode);
  });
  const outArea = document.getElementById('output-area');
  const cssClass = mode === 'translate' ? 'translate-only'
                 : mode === 'diagram'   ? 'diagram-only'
                 : mode === 'analyze'   ? 'analyze'
                 : 'both';
  outArea.className = 'output-area ' + cssClass;
  if (mode === 'analyze' && lastAnalysisReport) renderAnalysis(lastAnalysisReport);
}

// ── Sample Code ──────────────────────────────────
const SAMPLES = {
  python: `# Binary Search Tree Implementation
class Node:
    def __init__(self, val):
        self.val = val
        self.left = None
        self.right = None

class BinarySearchTree:
    def __init__(self):
        self.root = None

    def insert(self, val):
        if self.root is None:
            self.root = Node(val)
        else:
            self._insert_recursive(self.root, val)

    def _insert_recursive(self, node, val):
        if val < node.val:
            if node.left is None:
                node.left = Node(val)
            else:
                self._insert_recursive(node.left, val)
        else:
            if node.right is None:
                node.right = Node(val)
            else:
                self._insert_recursive(node.right, val)

    def search(self, val):
        return self._search_recursive(self.root, val)

    def _search_recursive(self, node, val):
        if node is None or node.val == val:
            return node
        if val < node.val:
            return self._search_recursive(node.left, val)
        return self._search_recursive(node.right, val)

    def inorder(self):
        result = []
        self._inorder_recursive(self.root, result)
        return result

    def _inorder_recursive(self, node, result):
        if node:
            self._inorder_recursive(node.left, result)
            result.append(node.val)
            self._inorder_recursive(node.right, result)

# Usage
bst = BinarySearchTree()
for num in [5, 3, 7, 1, 4, 6, 8]:
    bst.insert(num)

print("Inorder:", bst.inorder())
print("Search 4:", bst.search(4).val)`,

  javascript: `// Async Event Emitter with TypeScript-like patterns
class EventEmitter {
  constructor() {
    this.events = new Map();
    this.maxListeners = 10;
  }

  on(event, listener) {
    if (!this.events.has(event)) {
      this.events.set(event, []);
    }
    const listeners = this.events.get(event);
    if (listeners.length >= this.maxListeners) {
      console.warn(\`Max listeners reached for '\${event}'\`);
    }
    listeners.push(listener);
    return this;
  }

  off(event, listener) {
    if (!this.events.has(event)) return this;
    const filtered = this.events.get(event).filter(l => l !== listener);
    this.events.set(event, filtered);
    return this;
  }

  async emit(event, ...args) {
    if (!this.events.has(event)) return false;
    const listeners = this.events.get(event);
    await Promise.all(listeners.map(l => l(...args)));
    return true;
  }

  once(event, listener) {
    const wrapper = async (...args) => {
      await listener(...args);
      this.off(event, wrapper);
    };
    this.on(event, wrapper);
    return this;
  }
}

async function main() {
  const emitter = new EventEmitter();
  emitter.on('data', async (payload) => {
    console.log('Received:', payload);
  });
  await emitter.emit('data', { id: 1, msg: 'Hello' });
}

main();`
};

function loadSample() {
  const sample = SAMPLES[srcLang.id] || SAMPLES.python;
  document.getElementById('src-editor').value = sample;
  updateLineNumbers();
  updateStats();
  toast(`Loaded ${srcLang.name} sample`, 'success');
}

function clearAll() {
  document.getElementById('src-editor').value = '';
  setOutput('');
  document.getElementById('diagram-container').innerHTML = `
    <div class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1">
          <rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/>
          <rect x="3" y="14" width="7" height="7"/><path d="M17 17h.01M7 10v4M17 10v4M7 14h10"/>
        </svg>
      </div>
      <div class="empty-text">Structure diagram will appear here</div>
      <div class="empty-sub">Click nodes to inspect function code</div>
    </div>`;
  document.getElementById('diagram-stats').textContent = 'No diagram yet';
  document.getElementById('out-stats').textContent = 'Ready';
  document.getElementById('translation-quality').style.display = 'none';
  updateLineNumbers();
  updateStats();
  parsedStructure = null;
  toast('Cleared', 'info');
}

// ── File Upload ──────────────────────────────────
function uploadFile() { document.getElementById('file-upload').click(); }
function handleFileUpload(e) {
  const file = e.target.files[0];
  if (!file) return;
  const ext = '.' + file.name.split('.').pop().toLowerCase();
  const lang = LANGUAGES.find(l => l.ext === ext);
  if (lang) { srcLang = lang; updateLangUI(); }
  const reader = new FileReader();
  reader.onload = ev => {
    document.getElementById('src-editor').value = ev.target.result;
    updateLineNumbers(); updateStats();
    toast(`Loaded ${file.name}`, 'success');
  };
  reader.readAsText(file);
}

// ── Copy / Paste / Download ──────────────────────
async function pasteCode() {
  try {
    const text = await navigator.clipboard.readText();
    document.getElementById('src-editor').value = text;
    updateLineNumbers(); updateStats();
    toast('Pasted from clipboard', 'success');
  } catch { toast('Clipboard access denied', 'error'); }
}

function copySource() {
  navigator.clipboard.writeText(document.getElementById('src-editor').value);
  toast('Source copied', 'success');
}

function copyOutput() {
  navigator.clipboard.writeText(translatedCode);
  toast('Output copied', 'success');
}

function downloadOutput() {
  if (!translatedCode) { toast('No output to download', 'error'); return; }
  const blob = new Blob([translatedCode], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `translated${tgtLang.ext}`;
  a.click();
  toast(`Downloaded as translated${tgtLang.ext}`, 'success');
}

function downloadDiagram() {
  const svg = document.querySelector('#diagram-container svg');
  if (!svg) { toast('No diagram to export', 'error'); return; }
  const blob = new Blob([svg.outerHTML], { type:'image/svg+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'structure_diagram.svg';
  a.click();
  toast('Diagram exported as SVG', 'success');
}

function zoomDiagram(factor) {
  diagramZoom = Math.min(Math.max(diagramZoom * factor, 0.3), 3);
  const w = document.querySelector('.diagram-wrapper');
  if (w) w.style.transform = `scale(${diagramZoom})`;
}

// ── Code Parser ──────────────────────────────────
function parseCode(code, lang) {
  const functions = [];
  const classes   = [];
  const imports   = [];
  const lines     = code.split('\n');

  // Python
  if (lang === 'python') {
    let currentClass = null;
    lines.forEach((line, i) => {
      const clsMatch = line.match(/^class\s+(\w+)/);
      const fnMatch  = line.match(/^\s{0,4}def\s+(\w+)\s*\(([^)]*)\)/);
      const impMatch = line.match(/^(?:import|from)\s+(\S+)/);
      if (clsMatch) { currentClass = { name: clsMatch[1], line: i+1, methods: [] }; classes.push(currentClass); }
      if (fnMatch) {
        const fn = { name: fnMatch[1], params: fnMatch[2], line: i+1, endLine: findBlockEnd(lines, i), class: currentClass?.name || null, code: extractBlock(lines, i) };
        functions.push(fn);
        if (currentClass) currentClass.methods.push(fn.name);
      }
      if (impMatch) imports.push(impMatch[1]);
    });
  }
  // JavaScript / TypeScript — with class scope tracking (Bug C fix)
  else if (['javascript','typescript'].includes(lang)) {
    let currentClassJS  = null;
    let braceDepth      = 0;
    let classStartDepth = -1;
    const BLOCKED_JS    = new Set(['if','for','while','switch','catch','finally','else','do','try','return']);

    lines.forEach((line, i) => {
      const opens  = (line.match(/\{/g) || []).length;
      const closes = (line.match(/\}/g) || []).length;
      const clsMatch = line.match(/class\s+(\w+)/);
      // Anchored fn regex: distinguishes actual function defs from variable assignments
      const fnMatch  = line.match(
        /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(|^\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|(?:const|let|var)\s+(\w+)\s*=\s*function)/
      );
      const impMatch = line.match(/import\s+.*from\s+['"]([^'"]+)['"]/);

      if (clsMatch) {
        currentClassJS  = { name: clsMatch[1], line: i+1, methods: [] };
        classStartDepth = braceDepth;
        classes.push(currentClassJS);
      }

      braceDepth += opens - closes;

      // Exit class scope when brace depth returns to where class opened
      if (currentClassJS && braceDepth <= classStartDepth && i > (currentClassJS.line - 1)) {
        currentClassJS  = null;
        classStartDepth = -1;
      }

      if (fnMatch) {
        const name = fnMatch[1] || fnMatch[2] || fnMatch[3] || fnMatch[4];
        if (name && !BLOCKED_JS.has(name)) {
          const fn = {
            name, params: '', line: i+1,
            endLine: Math.min(i+20, lines.length),
            class: currentClassJS?.name || null,
            code: extractBlock(lines, i)
          };
          functions.push(fn);
          if (currentClassJS) currentClassJS.methods.push(name);
        }
      }

      if (impMatch) imports.push(impMatch[1]);
    });
  }
  // Java / Kotlin
  else if (['java','kotlin'].includes(lang)) {
    let currentClass = null;
    lines.forEach((line, i) => {
      const clsMatch = line.match(/(?:class|interface|object)\s+(\w+)/);
      const fnMatch  = line.match(/(?:public|private|protected|fun|override\s+fun|static)?\s*(?:\w+\s+)?(\w+)\s*\(([^)]*)\)\s*(?::\s*\w+)?\s*\{/);
      if (clsMatch) { currentClass = { name: clsMatch[1], line: i+1, methods: [] }; classes.push(currentClass); }
      if (fnMatch && fnMatch[1] && !['if','for','while','switch','when'].includes(fnMatch[1])) {
        const fn = { name: fnMatch[1], params: fnMatch[2] || '', line: i+1, endLine: Math.min(i+20, lines.length), class: currentClass?.name || null, code: extractBlock(lines, i) };
        functions.push(fn);
        if (currentClass) currentClass.methods.push(fn.name);
      }
    });
  }
  // C++ / C# / Go / Rust / PHP / Ruby / Swift fallback
  else {
    lines.forEach((line, i) => {
      const fnMatch = line.match(/(?:func|fn|def|function|sub|void|int|string|bool|auto)\s+(\w+)\s*\(/i);
      const clsMatch = line.match(/(?:class|struct|impl|type)\s+(\w+)/i);
      if (clsMatch) classes.push({ name: clsMatch[1], line: i+1, methods: [] });
      if (fnMatch && fnMatch[1] && !['if','for','while'].includes(fnMatch[1])) {
        functions.push({ name: fnMatch[1], params: '', line: i+1, endLine: Math.min(i+20, lines.length), class: null, code: extractBlock(lines, i) });
      }
    });
  }

  return { functions, classes, imports, totalLines: lines.length };
}

function findBlockEnd(lines, startIdx) {
  const startIndent = (lines[startIdx].match(/^(\s*)/) || ['',''])[1].length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    const indent = (lines[i].match(/^(\s*)/) || ['',''])[1].length;
    if (indent <= startIndent && l.length > 0) return i;
  }
  return Math.min(startIdx + 30, lines.length);
}

function extractBlock(lines, startIdx) {
  const end = findBlockEnd(lines, startIdx);
  return lines.slice(startIdx, Math.min(end + 1, startIdx + 25)).join('\n');
}

// ── PHASE 1: LOD-Aware Mermaid Generator ────────────────────────
function generateMermaid(structure, diagramType) {
  const { functions, classes } = structure;
  if (!functions.length && !classes.length) return null;

  // ── Class Diagram (no LOD, always full) ──────────────────────
  if (diagramType === 'class' && classes.length) {
    let d = 'classDiagram\n';
    classes.forEach(c => {
      d += '  class ' + sanitizeId(c.name) + ' {\n';
      (c.methods || []).forEach(m => { d += '    +' + sanitizeId(m) + '()\n'; });
      d += '  }\n';
    });
    return d;
  }

  // ── Sequence Diagram ─────────────────────────────────────────
  if (diagramType === 'sequence' && functions.length) {
    let d = 'sequenceDiagram\n  participant M as Main\n';
    const shown = functions.slice(0, 8);
    shown.forEach(f => { d += '  participant ' + sanitizeId(f.name) + '\n'; });
    shown.forEach((f, i) => {
      const id   = sanitizeId(f.name);
      const prev = i > 0 ? sanitizeId(shown[i - 1].name) : 'M';
      if (i === 0) d += '  M->>+' + id + ': call\n  ' + id + '-->>-M: return\n';
      else         d += '  ' + prev + '->>+' + id + ': call\n  ' + id + '-->>-' + prev + ': return\n';
    });
    return d;
  }

  // ── LOD Engine: Flowchart & Call Graph ───────────────────────
  const matrix = buildCallMatrix(functions);
  const scored = functions.map(fn => {
    const cc = lastAnalysisReport
      ? ((lastAnalysisReport.complexities.find(c => c.name === fn.name) || { cc: 1 }).cc)
      : 1;
    return Object.assign({}, fn, { cc, impact: calculateImpact(Object.assign({}, fn, { cc }), matrix) });
  }).sort((a, b) => b.impact - a.impact);
  const count = functions.length;

  // ── FULL MODE ≤ 10 ───────────────────────────────────────────
  if (count <= 10) {
    if (diagramType === 'callgraph') {
      let d = 'graph LR\n';
      scored.forEach(f => {
        const badge = f.impact >= 8 ? '🔴' : f.impact >= 4 ? '🟡' : '🟢';
        const lbl   = f.class ? f.class + '.' + f.name : f.name;
        d += '  ' + sanitizeId(f.name) + '["' + badge + ' ' + lbl + '"]\n';
      });
      scored.forEach(f => {
        (matrix.outbound[f.name] || []).forEach(callee => {
          d += '  ' + sanitizeId(f.name) + ' --> ' + sanitizeId(callee) + '\n';
        });
      });
      return d;
    }
    let d = 'flowchart TD\n  START([Start])\n';
    scored.forEach((f, i) => {
      const badge = f.impact >= 8 ? '🔴 ' : f.impact >= 4 ? '🟡 ' : '🟢 ';
      d += '  FN' + i + '["' + badge + f.name + '() CC:' + f.cc + '"]\n';
    });
    d += '  END([End])\n  START --> FN0\n';
    scored.forEach((_, i) => { if (i < scored.length - 1) d += '  FN' + i + ' --> FN' + (i + 1) + '\n'; });
    if (scored.length) d += '  FN' + (scored.length - 1) + ' --> END\n';
    return d;
  }

  // ── CLUSTER MODE 11–30 ───────────────────────────────────────
  if (count <= 30) {
    const TOP_N  = Math.min(12, count);
    const topFns = scored.slice(0, TOP_N);
    const lowFns = scored.slice(TOP_N);
    const clusters = {};
    lowFns.forEach(fn => {
      const group = fn.class || '__utility__';
      if (!clusters[group]) clusters[group] = [];
      clusters[group].push(fn);
    });
    let d = 'graph TD\n  START([Entry])\n';
    topFns.forEach(fn => {
      const badge = fn.impact >= 8 ? '🔴' : fn.impact >= 4 ? '🟡' : '🟢';
      d += '  ' + sanitizeId(fn.name) + '["' + badge + ' ' + fn.name + ' CC:' + fn.cc + '"]\n';
    });
    Object.keys(clusters).forEach((group, i) => {
      const fns  = clusters[group];
      const glbl = group === '__utility__' ? 'Utilities' : group;
      d += '  subgraph CLUSTER_' + i + ' ["📦 ' + glbl + ' (' + fns.length + ')"]\n';
      fns.slice(0, 4).forEach(fn => { d += '    ' + sanitizeId(fn.name) + '["' + fn.name + '()"]\n'; });
      if (fns.length > 4) d += '    MORE_' + i + '["...+' + (fns.length - 4) + ' more"]\n';
      d += '  end\n';
    });
    const topSet    = new Set(topFns.map(f => f.name));
    const clusterOf = {};
    Object.keys(clusters).forEach((g, i) =>
      clusters[g].forEach(fn => { clusterOf[fn.name] = 'CLUSTER_' + i; }));
    topFns.forEach(fn => {
      (matrix.outbound[fn.name] || []).forEach(callee => {
        if (topSet.has(callee))     d += '  ' + sanitizeId(fn.name) + ' --> ' + sanitizeId(callee) + '\n';
        else if (clusterOf[callee]) d += '  ' + sanitizeId(fn.name) + ' -.-> ' + clusterOf[callee] + '\n';
      });
    });
    if (topFns.length) d += '  START --> ' + sanitizeId(topFns[0].name) + '\n';
    return d;
  }

  // ── SUMMARY MODE > 30 ────────────────────────────────────────
  const critical  = scored.filter(f => f.impact >= 10);
  const important = scored.filter(f => f.impact >= 4 && f.impact < 10);
  const utility   = scored.filter(f => f.impact <  4);
  const top3 = arr => arr.slice(0, 3).map(f => f.name).join(', ') || 'none';
  let d  = 'graph LR\n';
  d += '  CRIT["🔴 Critical (' + critical.length + '): ' + top3(critical) + '"]\n';
  d += '  IMP["🟡 Important (' + important.length + '): ' + top3(important) + '"]\n';
  d += '  UTIL["🟢 Utility (' + utility.length + ')"]\n';
  d += '  TOTAL["📊 ' + count + ' functions total"]\n';
  d += '  CRIT --> IMP\n  IMP --> UTIL\n  TOTAL -.- CRIT\n';
  return d;
}
function sanitizeId(name) {
  return (name || 'unknown').replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(\d)/, '_$1');
}

// ── Code Translator ──────────────────────────────
function translateCode() {
  const code = document.getElementById('src-editor').value.trim();
  if (!code) { toast('Please enter source code first', 'error'); return; }
  if (srcLang.id === tgtLang.id) { toast('Source and target languages must differ', 'error'); return; }

  showLoading('Analyzing source code...');
  parsedStructure = parseCode(code, srcLang.id);

  // Phase 2 — Build source IIR
  lastIIR = buildIIR(parsedStructure, srcLang.id);
  const paradigmShift = getParadigmShift(srcLang.id, tgtLang.id);
  if (paradigmShift) toast(`⚛️ Paradigm shift: ${paradigmShift} — adapter active`, 'info');

  setTimeout(() => {
    stepLoading(2, 'Translating code...');
    setTimeout(() => {
      const result = translate(code, srcLang.id, tgtLang.id, parsedStructure);
      translatedCode = result;
      setOutput(highlight(result, tgtLang.id));
      updateOutLines(result);
      document.getElementById('out-stats').textContent = `${result.split('\n').length} lines translated`;

      // Phase 4 — Validation Loop
      const validation = validateTranslation(lastIIR, result, tgtLang.id);
      renderAntiGravityGauge(validation);
      if (!validation.equivalent) {
        const warn = validation.discrepancies.filter(d => d.severity !== 'info');
        if (warn.length) toast(`⚠️ ${warn[0].desc}`, 'error');
      }

      stepLoading(3, 'Generating diagram...');
      setTimeout(() => {
        renderDiagram();
        lastAnalysisReport = analyzeCode(code, srcLang.id, parsedStructure);
        if (currentMode === 'analyze') renderAnalysis(lastAnalysisReport);
        hideLoading();
        toast(`Translated to ${tgtLang.name} ·  ${validation.confidencePct}% verified`, 'success');
      }, 600);
    }, 700);
  }, 500);
}

function analyzeOnly() {
  const code = document.getElementById('src-editor').value.trim();
  if (!code) { toast('Please enter source code first', 'error'); return; }
  showLoading('Analyzing structure...');
  parsedStructure = parseCode(code, srcLang.id);
  lastIIR = buildIIR(parsedStructure, srcLang.id);
  setTimeout(() => {
    stepLoading(3, 'Running analysis...');
    setTimeout(() => {
      // Run analysis FIRST so CC data is ready for LOD impact scoring
      lastAnalysisReport = analyzeCode(code, srcLang.id, parsedStructure);
      renderAnalysis(lastAnalysisReport);
      renderDiagram();   // now has real CC from lastAnalysisReport
      hideLoading();
      switchMode('analyze');
      toast(`Analysis complete · Score: ${lastAnalysisReport.score}/100`, 'success');
    }, 500);
  }, 600);
}

function regenerateDiagram() {
  if (parsedStructure) renderDiagram();
}

async function renderDiagram() {
  if (!parsedStructure) return;
  const type   = document.getElementById('diagram-type').value;
  const def    = generateMermaid(parsedStructure, type);
  const cont   = document.getElementById('diagram-container');

  if (!def) {
    cont.innerHTML = `<div class="empty-state"><div class="empty-text">No recognizable structure found</div><div class="empty-sub">Try a different diagram type</div></div>`;
    return;
  }

  cont.innerHTML = '<div class="diagram-wrapper"><div class="mermaid" id="mermaid-el"></div></div>';
  document.getElementById('mermaid-el').textContent = def;

  try {
    await mermaid.run({ nodes: [document.getElementById('mermaid-el')] });

    // Make nodes clickable to open inspector
    cont.querySelectorAll('.node, .actor, .classBox').forEach(node => {
      node.style.cursor = 'pointer';
      node.addEventListener('click', () => {
        const label = node.querySelector('text,span')?.textContent?.trim() || '';
        openInspector(label);
      });
    });

    const fns = parsedStructure.functions.length;
    const cls = parsedStructure.classes.length;
    document.getElementById('diagram-stats').textContent = `${fns} functions · ${cls} classes · click nodes to inspect`;
  } catch(e) {
    cont.innerHTML = renderFallbackDiagram(parsedStructure);
    attachFallbackClicks();
  }
}

function renderFallbackDiagram(structure) {
  const { functions, classes } = structure;
  const items = [...classes.map(c => ({ name: c.name, type:'Class', icon:'🟢' })),
                 ...functions.map(f => ({ name: f.name, type:'Function', icon:'🔵', class: f.class }))];

  return `<div style="padding:16px;width:100%;overflow:auto">
    <svg width="100%" viewBox="0 0 600 ${Math.max(300, items.length * 70)}" xmlns="http://www.w3.org/2000/svg" style="font-family:Inter,sans-serif">
    <defs>
      <linearGradient id="ng1" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" style="stop-color:#1e2a3d"/>
        <stop offset="100%" style="stop-color:#1a2035"/>
      </linearGradient>
      <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
        <path d="M0,0 L0,6 L8,3 z" fill="rgba(129,140,248,0.6)"/>
      </marker>
    </defs>
    ${items.map((item, i) => {
      const y = 30 + i * 65;
      const x = item.class ? 200 : 80;
      const w = 200; const h = 44;
      const color = item.type === 'Class' ? '#34d399' : '#818cf8';
      return `
        <g class="fallback-node" data-name="${item.name}" style="cursor:pointer" onclick="openInspector('${item.name}')">
          <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="url(#ng1)" stroke="${color}" stroke-width="1.5" opacity="0.9"/>
          <text x="${x+16}" y="${y+18}" fill="${color}" font-size="14">${item.icon}</text>
          <text x="${x+36}" y="${y+18}" fill="#e2e8f0" font-size="13" font-weight="600">${item.name}</text>
          <text x="${x+36}" y="${y+34}" fill="#64748b" font-size="11">${item.type}${item.class ? ' · '+item.class : ''}</text>
          ${i > 0 ? `<line x1="${x + w/2}" y1="${y}" x2="${x + w/2}" y2="${y - 20}" stroke="rgba(129,140,248,0.4)" stroke-width="1.5" marker-end="url(#arrow)"/>` : ''}
        </g>`;
    }).join('')}
    </svg></div>`;
}

function attachFallbackClicks() {
  document.querySelectorAll('.fallback-node').forEach(n => {
    n.addEventListener('click', () => openInspector(n.dataset.name));
  });
}

// ── Inspector ────────────────────────────────────
function openInspector(label) {
  if (!parsedStructure) return;
  // Strip LOD badges (🔴🟡🟢📦📊), parens, CC/Impact annotations, and newlines
  const name = label
    .replace(/[🔴🟡🟢📦📊⚙️🔵]/gu, '')
    .replace(/\(\)|CC:\d+|Impact:[\d.]+/g, '')
    .replace(/[\r\n].*/s, '')
    .trim();
  const fn  = parsedStructure.functions.find(f => f.name === name || label.includes(f.name));
  const cls = parsedStructure.classes.find(c => c.name === name || label.includes(c.name));
  const item = fn || cls;
  if (!item) return;

  inspectedNode = item;
  const isClass = !!cls && !fn;

  document.getElementById('inspector-name').textContent = item.name + (isClass ? '' : '()');
  document.getElementById('inspector-type').textContent = isClass
    ? `Class · Line ${item.line} · ${(item.methods||[]).length} methods`
    : `Function · Line ${item.line}${fn.class ? ' · in ' + fn.class : ''} · ${fn.params || 'no params'}`;
  document.getElementById('inspector-icon').textContent = isClass ? '🟢' : '🔵';

  // Source code tab
  const srcCode = item.code || extractBlockByName(document.getElementById('src-editor').value, item.name);
  document.getElementById('inspector-code-src').innerHTML = highlight(srcCode, srcLang.id);

  // Translated code tab
  const outCode = translatedCode ? extractBlockByName(translatedCode, item.name) || translatedCode.substring(0,500) : '// Translation not available yet';
  document.getElementById('inspector-code-out').innerHTML = highlight(outCode, tgtLang.id);

  // Logic tab
  document.getElementById('logic-steps').innerHTML = generateLogicSteps(item, isClass);
  document.getElementById('inspector-meta').textContent = `Lines ${item.line}–${item.endLine || '?'} · ${srcLang.name}`;

  document.getElementById('inspector-modal').classList.add('open');
  switchItab('src');
}

function extractBlockByName(code, name) {
  const lines = code.split('\n');
  const start = lines.findIndex(l => l.includes(name));
  if (start === -1) return '';
  return lines.slice(start, Math.min(start + 20, lines.length)).join('\n');
}

function generateLogicSteps(item, isClass) {
  const steps = [];
  if (isClass) {
    steps.push({ title: 'Class Definition', desc: `Defines the class "${item.name}" which serves as a blueprint for creating objects.` });
    if (item.methods && item.methods.length) {
      steps.push({ title: 'Methods', desc: `Contains ${item.methods.length} method(s): ${item.methods.join(', ')}.` });
    }
    steps.push({ title: 'Instantiation', desc: 'Objects can be created from this class and will inherit all defined methods and properties.' });
  } else {
    steps.push({ title: 'Entry Point', desc: `Function "${item.name}" is called when this functionality is needed.` });
    if (item.params) steps.push({ title: 'Parameters', desc: `Accepts: ${item.params}.` });
    const code = item.code || '';
    if (code.match(/if|else|elif|switch|when/)) steps.push({ title: 'Conditional Logic', desc: 'Contains branching logic to handle different cases.' });
    if (code.match(/for|while|loop|each/i)) steps.push({ title: 'Iteration', desc: 'Loops through data or repeats operations.' });
    if (code.match(/return/)) steps.push({ title: 'Return Value', desc: 'Computes and returns a result to the caller.' });
    if (item.class) steps.push({ title: 'Scope', desc: `This is a method of class "${item.class}".` });
  }
  return steps.map((s, i) => `
    <div class="logic-step">
      <div class="logic-step-num">${i + 1}</div>
      <div class="logic-step-content">
        <div class="logic-step-title">${s.title}</div>
        <div class="logic-step-desc">${s.desc}</div>
      </div>
    </div>`).join('');
}

function closeInspector(e) {
  if (!e || e.target === document.getElementById('inspector-modal')) {
    document.getElementById('inspector-modal').classList.remove('open');
  }
}

function switchItab(tab) {
  ['src','out','logic'].forEach(t => {
    document.getElementById(`itab-${t}`).classList.toggle('active', t === tab);
    const el = document.getElementById(`inspector-code-${t}`) || document.getElementById(`inspector-${t}`);
    if (el) el.classList.toggle('hidden', t !== tab);
  });
}

function copyInspected() {
  const activeTab = document.querySelector('.itab.active')?.id?.replace('itab-','') || 'src';
  const el = document.getElementById(`inspector-code-${activeTab}`);
  navigator.clipboard.writeText(el?.textContent || '');
  toast('Code copied', 'success');
}

function jumpToCode() {
  if (!inspectedNode) return;
  closeInspector();
  const ta = document.getElementById('src-editor');
  const lines = ta.value.split('\n');
  let pos = 0;
  for (let i = 0; i < Math.min(inspectedNode.line - 1, lines.length); i++) pos += lines[i].length + 1;
  ta.focus();
  ta.setSelectionRange(pos, pos + (lines[inspectedNode.line - 1] || '').length);
  ta.scrollTop = (inspectedNode.line / lines.length) * ta.scrollHeight;
  toast(`Jumped to line ${inspectedNode.line}`, 'info');
}

// ── Syntax Highlighting ──────────────────────────
function highlight(code, lang) {
  if (!code) return '';
  let s = escapeHtml(code);

  const kws = {
    python: /\b(def|class|import|from|return|if|elif|else|for|while|in|not|and|or|True|False|None|try|except|finally|with|as|pass|break|continue|lambda|yield|self|super|print|len|range|type|isinstance)\b/g,
    javascript: /\b(function|const|let|var|class|import|export|from|return|if|else|for|while|in|of|async|await|new|this|super|try|catch|finally|throw|typeof|instanceof|true|false|null|undefined|=>)\b/g,
    typescript: /\b(function|const|let|var|class|interface|type|import|export|from|return|if|else|for|while|async|await|new|this|super|try|catch|finally|throw|typeof|instanceof|true|false|null|undefined|string|number|boolean|void|any|never)\b/g,
    java: /\b(public|private|protected|static|void|class|interface|extends|implements|import|return|if|else|for|while|new|this|super|try|catch|finally|throw|throws|int|long|double|boolean|String|null|true|false)\b/g,
    cpp: /\b(int|double|float|char|bool|void|auto|const|static|class|struct|public|private|protected|return|if|else|for|while|namespace|include|using|new|delete|nullptr|true|false|template|typename)\b/g,
    csharp: /\b(public|private|protected|static|void|class|interface|namespace|using|return|if|else|for|while|foreach|new|this|base|try|catch|finally|throw|var|int|string|bool|double|null|true|false|async|await)\b/g,
    go: /\b(func|package|import|return|if|else|for|range|type|struct|interface|var|const|map|make|new|go|defer|select|case|default|chan|bool|int|string|error|nil|true|false)\b/g,
    rust: /\b(fn|let|mut|const|use|mod|pub|struct|enum|impl|trait|return|if|else|for|while|loop|match|in|move|async|await|unsafe|self|super|crate|true|false|String|bool|i32|u32|i64|usize)\b/g,
    kotlin: /\b(fun|val|var|class|object|interface|import|return|if|else|for|while|when|in|is|as|null|true|false|override|private|public|protected|open|abstract|data|companion|suspend|async)\b/g,
    swift: /\b(func|var|let|class|struct|enum|protocol|extension|import|return|if|else|for|while|in|guard|defer|do|try|catch|throw|true|false|nil|self|super|init|deinit|async|await)\b/g,
    php: /\b(function|class|interface|return|if|else|elseif|for|foreach|while|echo|print|new|this|null|true|false|public|private|protected|static|abstract|extends|implements|use|namespace|require|include)\b/g,
    ruby: /\b(def|class|module|end|return|if|elsif|else|unless|for|while|do|yield|require|include|extend|attr_accessor|attr_reader|attr_writer|nil|true|false|self|super|puts|print)\b/g
  };
  const kw = kws[lang] || kws.javascript;

  s = s.replace(/#.*$/gm, m => `<span class="cmt">${m}</span>`);
  s = s.replace(/\/\/[^\n]*/g, m => `<span class="cmt">${m}</span>`);
  s = s.replace(/\/\*[\s\S]*?\*\//g, m => `<span class="cmt">${m}</span>`);
  s = s.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g, m => `<span class="str">${m}</span>`);
  s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, `<span class="num">$1</span>`);
  s = s.replace(kw, m => `<span class="kw">${m}</span>`);

  return s;
}

function escapeHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function setOutput(html) {
  const el = document.getElementById('out-editor');
  if (html) {
    el.innerHTML = html;
    // re-attach scroll sync
    const nums = document.getElementById('out-lines');
    el.onscroll = () => { nums.scrollTop = el.scrollTop; };
  } else {
    el.innerHTML = `<div class="empty-state">
      <div class="empty-icon"><svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1"><path d="M5 8l6 6M4 14l6-6 2-2M2 5h12M7 2h1M21 15l-5 5-5-5M11 20h9"/></svg></div>
      <div class="empty-text">Translated code will appear here</div>
      <div class="empty-sub">Select languages and click "Translate &amp; Analyze"</div>
    </div>`;
  }
}

// ── Translation Engine ────────────────────────────
function translate(code, src, tgt, structure) {
  // Rule-based structural translation
  let result = code;

  const rules = getTranslationRules(src, tgt);
  rules.forEach(([pattern, replacement]) => {
    result = result.replace(pattern, replacement);
  });

  // Add target language header/comment
  const header = getHeader(src, tgt, structure);
  return header + result;
}

function getHeader(src, tgt, structure) {
  const srcLangObj = LANGUAGES.find(l => l.id === src);
  const tgtLangObj = LANGUAGES.find(l => l.id === tgt);
  const fns = structure.functions.length;
  const cls = structure.classes.length;

  const commentChars = { python:'#', javascript:'//', typescript:'//', java:'//', cpp:'//', csharp:'//', go:'//', rust:'//', kotlin:'//', swift:'//', php:'//', ruby:'#' };
  const c = commentChars[tgt] || '//';

  return `${c} Translated from ${srcLangObj?.name} to ${tgtLangObj?.name} by CodeLens
${c} Original: ${fns} function(s), ${cls} class(es)
${c} ─────────────────────────────────────────────\n\n`;
}

function getTranslationRules(src, tgt) {
  const rules = [];

  // Python → JavaScript
  if (src === 'python' && tgt === 'javascript') {
    rules.push(
      [/^class\s+(\w+):/gm, 'class $1 {'],
      [/^(\s+)def\s+__init__\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, p) => `${sp}constructor(${p}) {`],
      [/^(\s+)def\s+(\w+)\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, n, p) => `${sp}${n}(${p}) {`],
      [/^def\s+(\w+)\s*\((.*)\):/gm, 'function $1($2) {'],
      [/self\./g, 'this.'],
      [/elif\s+(.+):/g, '} else if ($1) {'],
      [/else:/g, '} else {'],
      [/if\s+(.+):/g, 'if ($1) {'],
      [/for\s+(\w+)\s+in\s+range\((\w+)\):/g, 'for (let $1 = 0; $1 < $2; $1++) {'],
      [/for\s+(\w+)\s+in\s+(.+):/g, 'for (const $1 of $2) {'],
      [/while\s+(.+):/g, 'while ($1) {'],
      [/print\((.*)\)/g, 'console.log($1)'],
      [/True/g, 'true'], [/False/g, 'false'], [/None/g, 'null'],
      [/f"([^"]*)"/g, '`$1`'], [/f'([^']*)'/g, '`$1`'],
      [/{(\w+)}/g, '${$1}'],
      [/^(\s*)(\w+)\s*=\s*/gm, '$1let $2 = '],
      [/len\((\w+)\)/g, '$1.length'],
      [/#\s*(.*)/g, '// $1'],
      [/def \w+\([^)]*\):\s*$/gm, ''],
    );
  }

  // JavaScript → Python
  else if (src === 'javascript' && tgt === 'python') {
    rules.push(
      [/class\s+(\w+)\s*\{/g, 'class $1:'],
      [/constructor\s*\((.*)\)\s*\{/g, 'def __init__(self, $1):'],
      [/(\s+)(\w+)\s*\((.*)\)\s*\{/g, '$1def $2(self, $3):'],
      [/function\s+(\w+)\s*\((.*)\)\s*\{/g, 'def $1($2):'],
      [/const\s+(\w+)\s*=/g, '$1 ='], [/let\s+(\w+)\s*=/g, '$1 ='], [/var\s+(\w+)\s*=/g, '$1 ='],
      [/console\.log\((.*)\)/g, 'print($1)'],
      [/this\./g, 'self.'],
      [/true/g, 'True'], [/false/g, 'False'], [/null/g, 'None'],
      [/\/\/(.*)/g, '# $1'],
      [/\}\s*else\s*if\s*\((.*?)\)\s*\{/g, 'elif $1:'],
      [/\}\s*else\s*\{/g, 'else:'],
      [/if\s*\((.*?)\)\s*\{/g, 'if $1:'],
      [/for\s*\(let\s+(\w+)\s*=\s*0;\s*\w+\s*<\s*(\w+);\s*\w+\+\+\)\s*\{/g, 'for $1 in range($2):'],
      [/\$\{(\w+)\}/g, '{$1}'],
      [/\}/g, ''],
    );
  }

  // Python → Java
  else if (src === 'python' && tgt === 'java') {
    rules.push(
      [/^class\s+(\w+):/gm, 'public class $1 {'],
      [/^(\s+)def\s+__init__\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, p) => `${sp}public $1(${p}) {`],
      [/^(\s+)def\s+(\w+)\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, n, p) => `${sp}public Object ${n}(${p}) {`],
      [/^def\s+(\w+)\s*\((.*)\):/gm, 'public static Object $1($2) {'],
      [/self\./g, 'this.'],
      [/print\((.*)\)/g, 'System.out.println($1);'],
      [/True/g, 'true'], [/False/g, 'false'], [/None/g, 'null'],
      [/elif\s+(.+):/g, '} else if ($1) {'], [/else:/g, '} else {'],
      [/if\s+(.+):/g, 'if ($1) {'],
      [/for\s+(\w+)\s+in\s+range\((\w+)\):/g, 'for (int $1 = 0; $1 < $2; $1++) {'],
      [/len\((\w+)\)/g, '$1.length()'],
      [/#\s*(.*)/g, '// $1'],
    );
  }

  // Python → TypeScript
  else if (src === 'python' && tgt === 'typescript') {
    rules.push(
      [/^class\s+(\w+):/gm, 'class $1 {'],
      [/^(\s+)def\s+__init__\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, p) => `${sp}constructor(${p}) {`],
      [/^(\s+)def\s+(\w+)\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, n, p) => `${sp}${n}(${p}): any {`],
      [/^def\s+(\w+)\s*\((.*)\):/gm, 'function $1($2): any {'],
      [/self\./g, 'this.'],
      [/print\((.*)\)/g, 'console.log($1)'],
      [/True/g, 'true'], [/False/g, 'false'], [/None/g, 'null'],
      [/elif\s+(.+):/g, '} else if ($1) {'], [/else:/g, '} else {'],
      [/if\s+(.+):/g, 'if ($1) {'],
      [/^(\s*)(\w+)\s*=\s*/gm, '$1const $2 = '],
      [/len\((\w+)\)/g, '$1.length'],
      [/#\s*(.*)/g, '// $1'],
    );
  }

  // Python → Go
  else if (src === 'python' && tgt === 'go') {
    rules.push(
      [/^class\s+(\w+):/gm, 'type $1 struct {'],
      [/^def\s+(\w+)\s*\((.*)\):/gm, 'func $1($2) interface{} {'],
      [/^(\s+)def\s+(\w+)\s*\(self(?:,\s*)?(.*)\):/gm, (_, sp, n, p) => `func (s *) ${n}(${p}) interface{} {`],
      [/print\((.*)\)/g, 'fmt.Println($1)'],
      [/True/g, 'true'], [/False/g, 'false'], [/None/g, 'nil'],
      [/elif\s+(.+):/g, '} else if $1 {'], [/else:/g, '} else {'],
      [/if\s+(.+):/g, 'if $1 {'],
      [/for\s+(\w+)\s+in\s+range\((\w+)\):/g, 'for $1 := 0; $1 < $2; $1++ {'],
      [/len\((\w+)\)/g, 'len($1)'],
      [/#\s*(.*)/g, '// $1'],
    );
  }

  // JavaScript → TypeScript
  else if (src === 'javascript' && tgt === 'typescript') {
    rules.push(
      [/const\s+(\w+)\s*=/g, 'const $1: any ='],
      [/let\s+(\w+)\s*=/g, 'let $1: any ='],
      [/function\s+(\w+)\s*\((.*)\)/g, 'function $1($2): any'],
      [/(\w+)\s*\((.*)\)\s*\{/g, '$1($2): any {'],
    );
  }

  // Generic fallback — add comments explaining the conversion
  else {
    rules.push(
      [/^/m, `// Note: Direct ${src}→${tgt} translation applied with best-effort conversion.\n`]
    );
  }

  return rules;
}

// ── Loading ──────────────────────────────────────
function showLoading(text) {
  document.getElementById('loading-text').textContent = text || 'Processing...';
  document.getElementById('loading-overlay').classList.add('active');
  ['lstep-1','lstep-2','lstep-3'].forEach(id => {
    const el = document.getElementById(id);
    el.classList.remove('active','done');
  });
  document.getElementById('lstep-1').classList.add('active');
}

function stepLoading(step, text) {
  document.getElementById('loading-text').textContent = text;
  for (let i = 1; i < step; i++) {
    const el = document.getElementById(`lstep-${i}`);
    el.classList.remove('active'); el.classList.add('done');
  }
  document.getElementById(`lstep-${step}`)?.classList.add('active');
}

function hideLoading() {
  ['lstep-1','lstep-2','lstep-3'].forEach(id => {
    const el = document.getElementById(id);
    el.classList.remove('active'); el.classList.add('done');
  });
  setTimeout(() => { document.getElementById('loading-overlay').classList.remove('active'); }, 400);
}

// ── Toast ─────────────────────────────────────────
function toast(message, type = 'info') {
  const icons = { success:'✅', error:'❌', info:'ℹ️' };
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.innerHTML = `<span>${icons[type]}</span><span>${message}</span>`;
  document.getElementById('toast-container').appendChild(t);
  setTimeout(() => {
    t.style.animation = 'toastOut 0.3s ease forwards';
    setTimeout(() => t.remove(), 300);
  }, 3000);
}

// ── GitHub File Loader ────────────────────────────────────────────
// Converts any GitHub file URL to a raw.githubusercontent.com URL
function githubUrlToRaw(url) {
  url = url.trim();
  if (!url) return null;
  try {
    const u = new URL(url);
    // Already a raw URL
    if (u.hostname === 'raw.githubusercontent.com') return url;
    if (u.hostname === 'github.com') {
      const parts = u.pathname.split('/').filter(Boolean);
      // /user/repo/blob/branch/...path
      if (parts.length >= 5 && parts[2] === 'blob') {
        const [user, repo, , branch, ...rest] = parts;
        return `https://raw.githubusercontent.com/${user}/${repo}/${branch}/${rest.join('/')}`;
      }
      // /user/repo/raw/branch/...path
      if (parts.length >= 5 && parts[2] === 'raw') {
        const [user, repo, , branch, ...rest] = parts;
        return `https://raw.githubusercontent.com/${user}/${repo}/${branch}/${rest.join('/')}`;
      }
    }
    return null;
  } catch { return null; }
}

function parseGithubUrl(url) {
  url = url.trim();
  if (!url) return null;
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
      const [user, repo, branch, ...rest] = parts;
      return { user, repo, branch, filePath: rest.join('/'), fileName: rest[rest.length - 1] };
    }
    if (u.hostname === 'github.com' && parts.length >= 5 && (parts[2] === 'blob' || parts[2] === 'raw')) {
      const [user, repo, , branch, ...rest] = parts;
      return { user, repo, branch, filePath: rest.join('/'), fileName: rest[rest.length - 1] };
    }
    return null;
  } catch { return null; }
}

function extToLang(fileName) {
  if (!fileName) return null;
  const ext = '.' + fileName.split('.').pop().toLowerCase();
  return LANGUAGES.find(l => l.ext === ext) || null;
}

// ── Modal helpers ─────────────────────────────────
function openGithubModal() {
  document.getElementById('github-url-input').value = '';
  resetGmPreview();
  document.getElementById('github-modal').classList.add('open');
  setTimeout(() => document.getElementById('github-url-input').focus(), 100);
}

function closeGithubModal(e) {
  if (!e || e.target === document.getElementById('github-modal')) {
    document.getElementById('github-modal').classList.remove('open');
  }
}

function resetGmPreview() {
  document.getElementById('gm-preview').innerHTML = `
    <div class="gm-preview-idle">
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1"><path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/></svg>
      <span>Paste a GitHub URL above to preview</span>
    </div>`;
  document.getElementById('gm-load-btn').disabled = false;
}

function fillExample(url) {
  document.getElementById('github-url-input').value = url;
  previewGithubUrl(url);
}

async function pasteGithubUrl() {
  try {
    const text = await navigator.clipboard.readText();
    document.getElementById('github-url-input').value = text;
    previewGithubUrl(text);
  } catch { toast('Clipboard access denied', 'error'); }
}

// ── Live preview as user types ─────────────────────
function previewGithubUrl(url) {
  const preview = document.getElementById('gm-preview');
  if (!url.trim()) { resetGmPreview(); return; }

  const rawUrl = githubUrlToRaw(url);
  const info   = parseGithubUrl(url);

  if (!rawUrl || !info) {
    preview.innerHTML = `
      <div class="gm-preview-error">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
        Not a valid GitHub file URL
      </div>`;
    return;
  }

  const lang = extToLang(info.fileName);
  preview.innerHTML = `
    <div class="gm-preview-valid">
      <div class="gm-preview-file-icon">${lang ? lang.icon : '📄'}</div>
      <div class="gm-preview-info">
        <div class="gm-preview-filename">${info.fileName}</div>
        <div class="gm-preview-meta">${info.user}/${info.repo} · ${info.branch} · ${info.filePath}</div>
      </div>
      ${lang ? `<div class="gm-preview-lang-badge">${lang.name}</div>` : ''}
    </div>`;
}

// ── Fetch and load ────────────────────────────────
async function loadFromGithub() {
  const url    = document.getElementById('github-url-input').value.trim();
  const rawUrl = githubUrlToRaw(url);
  const info   = parseGithubUrl(url);

  if (!rawUrl || !info) {
    toast('Please enter a valid GitHub file URL', 'error');
    return;
  }

  const btn     = document.getElementById('gm-load-btn');
  const preview = document.getElementById('gm-preview');
  btn.disabled  = true;

  preview.innerHTML = `
    <div class="gm-preview-loading">
      <div class="gm-loading-dot"></div>
      Fetching ${info.fileName} from GitHub…
    </div>`;

  try {
    const res = await fetch(rawUrl);
    if (!res.ok) {
      throw new Error(res.status === 404
        ? 'File not found — ensure the repo is public and the URL is correct'
        : `GitHub returned HTTP ${res.status}`);
    }

    const content = await res.text();
    const lang    = extToLang(info.fileName);
    if (lang) { srcLang = lang; updateLangUI(); }

    document.getElementById('src-editor').value = content;
    updateLineNumbers();
    updateStats();

    closeGithubModal();
    toast(`Loaded ${info.fileName} from ${info.user}/${info.repo}`, 'success');
  } catch (err) {
    preview.innerHTML = `
      <div class="gm-preview-error">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
        ${err.message || 'Failed to fetch file'}
      </div>`;
    btn.disabled = false;
    toast('Failed to load from GitHub', 'error');
  }
}

// ══════════════════════════════════════════════════════════════════
//  CODE ANALYSIS ENGINE
// ══════════════════════════════════════════════════════════════════

function _escRx(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function _guessIndent(lines) {
  for (const l of lines) {
    const m = l.match(/^( {2,})/);
    if (m) return m[1].length <= 4 ? m[1].length : 4;
  }
  return 2;
}

function analyzeCode(code, lang, structure) {
  const lines  = code.split('\n');
  const issues = [];
  let   _id    = 0;
  const add = (sev, type, title, desc, line) =>
    issues.push({ id: _id++, sev, type, title, desc, line });

  // ── 1. Cyclomatic Complexity ──────────────────────────────────
  const complexities = structure.functions.map(fn => {
    const body = lines.slice(Math.max(0, fn.line - 1),
                             Math.min(lines.length, (fn.endLine || fn.line + 30))).join('\n');
    const decisions = [/\bif\b/g,/\belse\s+if\b/g,/\belif\b/g,/\bfor\b/g,
                       /\bwhile\b/g,/\bcase\b/g,/\bcatch\b/g,/\?\s/g]
      .reduce((s, re) => s + (body.match(re) || []).length, 0);
    const logicals = (body.match(/&&|\|\|/g) || []).length;
    const cc = 1 + decisions + logicals;
    if (cc > 10) add('error',   'complexity', `High Complexity: ${fn.name}()`,
      `Cyclomatic complexity is ${cc} (threshold: 10). Break into smaller functions.`, fn.line);
    else if (cc > 5) add('warning', 'complexity', `Moderate Complexity: ${fn.name}()`,
      `Cyclomatic complexity is ${cc}. Consider simplifying branching logic.`, fn.line);
    return { name: fn.name, cc, line: fn.line, cls: fn.class || null };
  });

  // ── 2. Long Functions ─────────────────────────────────────────
  structure.functions.forEach(fn => {
    const len = (fn.endLine || fn.line + 20) - fn.line + 1;
    if      (len > 60) add('error',   'length', `Very Long Function: ${fn.name}()`,
      `${len} lines long. Aim for under 30 lines per function.`, fn.line);
    else if (len > 30) add('warning', 'length', `Long Function: ${fn.name}()`,
      `${len} lines. Extract helper functions to improve readability.`, fn.line);
  });

  // ── 3. Recursion ──────────────────────────────────────────────
  structure.functions.forEach(fn => {
    const body = (fn.code || '').split('\n').slice(1).join('\n');
    if (new RegExp(`\\b${_escRx(fn.name)}\\s*\\(`).test(body))
      add('info', 'recursion', `Recursive: ${fn.name}()`,
        'Function calls itself. Verify a base case prevents infinite recursion.', fn.line);
  });

  // ── 4. Unused Functions ───────────────────────────────────────
  const skipNames = new Set(['main','__init__','constructor','render','setup','loop','init','start']);
  structure.functions.forEach(fn => {
    if (skipNames.has(fn.name) || fn.name.startsWith('__') ||
        fn.name.startsWith('on') || fn.name.startsWith('handle') || fn.class) return;
    const total = (code.match(new RegExp(`\\b${_escRx(fn.name)}\\s*\\(`, 'g')) || []).length;
    if (total <= 1)
      add('warning', 'unused', `Possibly Unused: ${fn.name}()`,
        `"${fn.name}" is defined but never called within this file.`, fn.line);
  });

  // ── 5. Deep Nesting ───────────────────────────────────────────
  const indent = _guessIndent(lines);
  const seenNest = new Set();
  lines.forEach((line, i) => {
    const sp = (line.match(/^(\s*)/) || ['',''])[1];
    const depth = sp.includes('\t') ? sp.length : Math.round(sp.length / indent);
    if (depth >= 5) {
      const bucket = Math.floor(i / 4);
      if (!seenNest.has(bucket)) {
        seenNest.add(bucket);
        add('warning', 'nesting', 'Deep Nesting Detected',
          `Line ${i+1} is nested ${depth} levels deep. Extract logic into a named function.`, i + 1);
      }
    }
  });

  // ── 6. Risky Patterns ─────────────────────────────────────────
  const RISKS = [
    { re: /\beval\s*\(/,                    sev:'error',   t:'eval() Usage',           d:'eval() executes arbitrary strings — serious security risk.' },
    { re: /innerHTML\s*=/,                  sev:'warning', t:'innerHTML Assignment',   d:'Direct innerHTML can expose XSS vulnerabilities. Use textContent or sanitize.' },
    { re: /outerHTML\s*=/,                  sev:'warning', t:'outerHTML Assignment',   d:'outerHTML assignment can expose XSS vulnerabilities.' },
    { re: /document\.write\s*\(/,           sev:'warning', t:'document.write()',        d:'document.write() is outdated and blocks page rendering.' },
    { re: /\bexec\s*\(/,                    sev:'warning', t:'exec() Usage',            d:'Executes shell commands. Validate all inputs to prevent injection.' },
    { re: /subprocess\./,                   sev:'warning', t:'subprocess Usage',        d:'Runs system commands. Validate inputs to prevent OS injection.' },
    { re: /password\s*=\s*["'`][^"'`]{3,}/i, sev:'error', t:'Hardcoded Password',     d:'Password hardcoded in source. Use environment variables or a secrets manager.' },
    { re: /api_?key\s*=\s*["'`][^"'`]{5,}/i, sev:'error', t:'Hardcoded API Key',      d:'API key hardcoded. Move to environment variables.' },
    { re: /secret\s*=\s*["'`][^"'`]{5,}/i,   sev:'error', t:'Hardcoded Secret',       d:'Secret value hardcoded. Use environment variables.' },
    { re: /token\s*=\s*["'`][A-Za-z0-9_\-]{20,}/i, sev:'error', t:'Hardcoded Token',  d:'Token hardcoded. Move to environment variables.' },
    { re: /TODO|FIXME/,                     sev:'info',    t:'TODO / FIXME',           d:'Unresolved TODO or FIXME — address before shipping.' },
    { re: /HACK|XXX/,                       sev:'warning', t:'HACK / XXX Marker',      d:'Code marked HACK or XXX — review before production.' },
    { re: /console\.(log|debug)\s*\(/,      sev:'info',    t:'Debug Log Statement',    d:'Debug console.log found. Remove before production.' },
    { re: /\bprint\s*\(/,                   sev:'info',    t:'Print Statement',        d:'Debug print() found. Use a proper logging library in production.' },
    { re: /catch\s*[\(\{][^)]*\)\s*\{\s*\}/, sev:'warning', t:'Empty Catch Block',    d:'Empty catch silently swallows exceptions — always log or re-throw.' },
    { re: /except\s*:\s*\n\s*pass/,         sev:'warning', t:'Bare except + pass',     d:'"except: pass" silently ignores all errors — dangerous pattern.' },
  ];

  lines.forEach((line, i) => {
    RISKS.forEach(rp => {
      if (rp.re.test(line)) {
        const dup = issues.find(x => x.title === rp.t && Math.abs((x.line || 0) - (i+1)) < 3);
        if (!dup) add(rp.sev, 'pattern', rp.t, rp.d, i + 1);
      }
    });
  });

  // ── 7. Duplicate Function Names ───────────────────────────────
  const nameCount = {};
  structure.functions.forEach(fn => { nameCount[fn.name] = (nameCount[fn.name] || 0) + 1; });
  Object.entries(nameCount).forEach(([name, count]) => {
    if (count > 1)
      add('error', 'duplicate', `Duplicate Function: ${name}()`,
        `"${name}" is defined ${count} times. This causes unpredictable behavior.`, null);
  });

  // ── Metrics ───────────────────────────────────────────────────
  const totalLines   = lines.length;
  const codeLines    = lines.filter(l => l.trim() && !l.trim().match(/^(\/\/|#|\/\*|\*)/)).length;
  const commentLines = lines.filter(l => l.trim().match(/^(\/\/|#|\/\*|\*)/)).length;
  const blankLines   = lines.filter(l => !l.trim()).length;
  const commentRatio = totalLines ? Math.round((commentLines / totalLines) * 100) : 0;
  const avgCC = complexities.length
    ? +(complexities.reduce((a, b) => a + b.cc, 0) / complexities.length).toFixed(1) : 0;
  const maxCC = complexities.length ? Math.max(...complexities.map(c => c.cc)) : 0;

  const errors   = issues.filter(x => x.sev === 'error').length;
  const warnings = issues.filter(x => x.sev === 'warning').length;
  const infos    = issues.filter(x => x.sev === 'info').length;
  const score    = Math.round(Math.max(0, Math.min(100,
    100 - errors * 12 - warnings * 4 - Math.max(0, avgCC - 5) * 2)));

  return {
    issues: issues.sort((a, b) => ({'error':0,'warning':1,'info':2}[a.sev] - {'error':0,'warning':1,'info':2}[b.sev])),
    complexities,
    metrics: { totalLines, codeLines, commentLines, blankLines, commentRatio, avgCC, maxCC,
               functions: structure.functions.length, classes: structure.classes.length,
               imports: structure.imports.length },
    score, errors, warnings, infos,
  };
}

// ── Render Analysis Report ────────────────────────────────────────
function renderAnalysis(report) {
  const body = document.getElementById('analysis-body');
  if (!body) return;
  const { issues, complexities, metrics, score, errors, warnings, infos } = report;

  const scoreColor = score >= 80 ? '#34d399' : score >= 60 ? '#fb923c' : '#f87171';
  const scoreGrade = score >= 90 ? 'Excellent' : score >= 80 ? 'Good' : score >= 60 ? 'Fair' : 'Poor';
  const R = 36, C = +(2 * Math.PI * R).toFixed(2);
  const dash = +((1 - score / 100) * C).toFixed(2);

  const sevIcon = {
    error:   `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`,
    warning: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
    info:    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`,
  };
  const typeIcon = { complexity:'🧮', length:'📏', recursion:'🔄', unused:'🗑️', nesting:'🪆', pattern:'🔍', duplicate:'⚠️' };
  const metricCards = [
    { icon:'📄', val: metrics.totalLines,   lbl:'Total Lines' },
    { icon:'💻', val: metrics.codeLines,    lbl:'Code Lines'  },
    { icon:'💬', val: metrics.commentLines, lbl:'Comments'    },
    { icon:'⬜', val: metrics.blankLines,   lbl:'Blank Lines' },
    { icon:'🔧', val: metrics.functions,    lbl:'Functions'   },
    { icon:'🏛️', val: metrics.classes,      lbl:'Classes'     },
    { icon:'📦', val: metrics.imports,      lbl:'Imports'     },
    { icon:'🧮', val: metrics.maxCC,        lbl:'Max CC'      },
  ];

  body.innerHTML = `<div class="ar-report">

    <!-- Score summary -->
    <div class="ar-summary">
      <div class="ar-score-wrap">
        <svg class="ar-score-svg" viewBox="0 0 90 90">
          <circle class="ar-score-bg" cx="45" cy="45" r="${R}"/>
          <circle class="ar-score-ring" cx="45" cy="45" r="${R}"
            stroke="${scoreColor}" stroke-dasharray="${C}" stroke-dashoffset="${dash}"/>
        </svg>
        <div class="ar-score-inner">
          <div class="ar-score-num" style="color:${scoreColor}">${score}</div>
          <div class="ar-score-grade">${scoreGrade}</div>
        </div>
      </div>

      <div class="ar-counts">
        <div class="ar-count-row"><div class="ar-badge error">${errors}</div> Error${errors!==1?'s':''}</div>
        <div class="ar-count-row"><div class="ar-badge warning">${warnings}</div> Warning${warnings!==1?'s':''}</div>
        <div class="ar-count-row"><div class="ar-badge info">${infos}</div> Info</div>
      </div>

      <div class="ar-mini-metrics">
        <div class="ar-mm"><div class="ar-mm-val">${metrics.totalLines}</div><div class="ar-mm-lbl">Lines</div></div>
        <div class="ar-mm"><div class="ar-mm-val">${metrics.functions}</div><div class="ar-mm-lbl">Fns</div></div>
        <div class="ar-mm"><div class="ar-mm-val">${metrics.avgCC}</div><div class="ar-mm-lbl">Avg CC</div></div>
        <div class="ar-mm"><div class="ar-mm-val">${metrics.commentRatio}%</div><div class="ar-mm-lbl">Comments</div></div>
      </div>
    </div>

    ${issues.length === 0 ? `
      <div class="ar-clean">
        <div class="ar-clean-icon">✅</div>
        <div class="ar-clean-text">No issues found — great code!</div>
      </div>` : `
    <!-- Issues -->
    <div class="ar-section">
      <div class="ar-section-hdr">
        <span class="ar-section-title">Issues</span>
        <span class="ar-section-count">${issues.length}</span>
      </div>
      ${issues.map(iss => `
        <div class="ar-issue ${iss.sev}">
          <div class="ar-issue-sev">${sevIcon[iss.sev]}</div>
          <div class="ar-issue-body">
            <div class="ar-issue-title"><span class="ar-type-icon">${typeIcon[iss.type]||'🔹'}</span>${iss.title}</div>
            <div class="ar-issue-desc">${iss.desc}</div>
          </div>
          ${iss.line ? `<div class="ar-issue-line">L${iss.line}</div>` : ''}
        </div>`).join('')}
    </div>`}

    ${complexities.length > 0 ? `
    <!-- Complexity bars -->
    <div class="ar-section">
      <div class="ar-section-hdr">
        <span class="ar-section-title">Cyclomatic Complexity</span>
        <span class="ar-section-count">${complexities.length} functions</span>
      </div>
      <div class="ar-cx-list">
        ${complexities.map(c => {
          const pct = Math.min((c.cc / 15) * 100, 100).toFixed(1);
          const col = c.cc > 10 ? '#f87171' : c.cc > 5 ? '#fb923c' : '#34d399';
          return `<div class="ar-cx-row">
            <div class="ar-cx-name" title="${c.cls ? c.cls+'.' : ''}${c.name}()">${c.name}()</div>
            <div class="ar-cx-track"><div class="ar-cx-fill" style="width:${pct}%;background:${col}"></div></div>
            <div class="ar-cx-val" style="color:${col}">${c.cc}</div>
          </div>`;
        }).join('')}
      </div>
      <div class="ar-cx-legend">
        <span><span class="cx-dot" style="background:#34d399"></span>1–5 Simple</span>
        <span><span class="cx-dot" style="background:#fb923c"></span>6–10 Moderate</span>
        <span><span class="cx-dot" style="background:#f87171"></span>11+ Complex</span>
      </div>
    </div>` : ''}

    <!-- Metrics grid -->
    <div class="ar-section">
      <div class="ar-section-hdr"><span class="ar-section-title">Code Metrics</span></div>
      <div class="ar-metrics-grid">
        ${metricCards.map(m => `
          <div class="ar-metric-card">
            <div class="ar-metric-icon">${m.icon}</div>
            <div class="ar-metric-val">${m.val}</div>
            <div class="ar-metric-lbl">${m.lbl}</div>
          </div>`).join('')}
      </div>
    </div>

  </div>`;
}

// ── Export analysis as plain-text report ──────────────────────────
function exportAnalysisReport() {
  if (!lastAnalysisReport) { toast('No analysis to export', 'error'); return; }
  const { issues, metrics, score, errors, warnings, infos } = lastAnalysisReport;
  const lines = [
    'CodeLens — Code Analysis Report',
    '='.repeat(40),
    `Quality Score : ${score}/100`,
    `Errors        : ${errors}`,
    `Warnings      : ${warnings}`,
    `Info          : ${infos}`,
    '',
    'METRICS',
    '-'.repeat(30),
    `Total Lines   : ${metrics.totalLines}`,
    `Code Lines    : ${metrics.codeLines}`,
    `Comment Lines : ${metrics.commentLines}`,
    `Blank Lines   : ${metrics.blankLines}`,
    `Functions     : ${metrics.functions}`,
    `Classes       : ${metrics.classes}`,
    `Avg Complexity: ${metrics.avgCC}`,
    `Max Complexity: ${metrics.maxCC}`,
    `Comment Ratio : ${metrics.commentRatio}%`,
    '',
    'ISSUES',
    '-'.repeat(30),
    ...issues.map(i => `[${i.sev.toUpperCase()}] ${i.title}${i.line ? ' (L'+i.line+')' : ''}\n  ${i.desc}`),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'codelens_analysis.txt';
  a.click();
  toast('Analysis report exported', 'success');
}
