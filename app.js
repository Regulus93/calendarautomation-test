'use strict';

const SHIFT_TYPES = ['Nappalos', 'Éjszakás', 'Délelőtt'];
const MONTHS = {
  januar:1, februar:2, marcius:3, aprilis:4, majus:5, junius:6,
  julius:7, augusztus:8, szeptember:9, oktober:10, november:11, december:12
};
const $ = (id) => document.getElementById(id);
let selectedFile = null;
let recognizedEvents = [];
let worker = null;

$('imageFile').addEventListener('change', () => {
  selectedFile = $('imageFile').files[0] || null;
  $('fileMeta').textContent = selectedFile
    ? `${selectedFile.name} · ${(selectedFile.size / 1024).toFixed(0)} KB`
    : 'Még nincs kiválasztott kép.';
  $('recognizeBtn').disabled = !selectedFile;
  $('resultPanel').hidden = true;
});
$('recognizeBtn').addEventListener('click', runRecognition);
$('resetBtn').addEventListener('click', () => {
  $('imageFile').value = '';
  selectedFile = null;
  recognizedEvents = [];
  $('fileMeta').textContent = 'Még nincs kiválasztott kép.';
  $('recognizeBtn').disabled = true;
  $('resultPanel').hidden = true;
});
$('downloadIcs').addEventListener('click', downloadIcs);

function fold(value) {
  return String(value || '').toLocaleLowerCase('hu').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}
function cleanToken(value) { return fold(value).replace(/[^a-z]/g, ''); }
function editDistance(a, b) {
  const row = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = old;
    }
  }
  return row[b.length];
}
function similarity(a, b) {
  if (!a || !b) return 0;
  if (b.includes(a)) return Math.min(.98, .72 + .04 * a.length);
  let best = 0;
  for (let i = 0; i <= Math.max(0, b.length - a.length); i++) {
    const part = b.slice(i, i + a.length);
    best = Math.max(best, 1 - editDistance(a, part) / Math.max(a.length, part.length));
  }
  return best;
}
function canonicalLabel(text) {
  const raw = cleanToken(text);
  if (!raw) return {label:null, score:0};
  let bestLabel = null, bestScore = 0;
  for (const label of SHIFT_TYPES) {
    const score = similarity(raw, cleanToken(label));
    if (score > bestScore) { bestScore = score; bestLabel = label; }
  }
  return {label: bestScore >= .56 ? bestLabel : null, score: bestScore};
}
function monthFromText(text) {
  const normalized = fold(text);
  for (const [name, month] of Object.entries(MONTHS)) if (normalized.includes(name)) return month;
  return null;
}
function cluster(values, tolerance) {
  const groups = [];
  for (const value of [...values].sort((a,b) => a-b)) {
    const last = groups[groups.length - 1];
    if (!last || value - last.reduce((a,b)=>a+b,0)/last.length > tolerance) groups.push([value]);
    else last.push(value);
  }
  return groups.map(g => g.reduce((a,b)=>a+b,0)/g.length);
}
function dateParts(year, month, day) {
  return `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
}
function daysInMonth(year, month) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }
function setProgress(percent, message) {
  $('progressArea').hidden = false;
  $('progressBar').style.width = `${Math.max(0,Math.min(100,percent))}%`;
  $('statusText').textContent = message;
}

async function getWorker() {
  if (worker) return worker;
  worker = await Tesseract.createWorker('hun+eng', 1, {
    logger: m => {
      if (m.status === 'recognizing text') setProgress(15 + m.progress * 65, 'Szövegfelismerés…');
      else if (m.status) setProgress(5, `OCR előkészítése: ${m.status}`);
    }
  });
  return worker;
}
async function recognizeText(ocr, canvas, psm) {
  await ocr.setParameters({ tessedit_pageseg_mode: String(psm) });
  // A sima szöveg mellett TSV-t kérünk: ebben a szavak koordinátái
  // táblázatos formában szerepelnek, így nem függünk a v6 blocks objektum
  // belső (verziónként változó) beágyazási szerkezetétől.
  const result = await ocr.recognize(canvas, {}, { text: true, tsv: true });
  return result.data;
}
function canvasFromImage(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  canvas.getContext('2d', {willReadFrequently:true}).drawImage(image, 0, 0);
  return canvas;
}
function loadImage(file) {
  return new Promise((resolve,reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('A kiválasztott kép nem olvasható.')); };
    image.src = url;
  });
}
function extractWords(data) {
  // Elsődlegesen a TSV kimenetet dolgozzuk fel. A TSV oszlopai stabilan
  // tartalmazzák a szó szövegét, koordinátáit és OCR-biztonságát.
  if (typeof data.tsv === 'string' && data.tsv.trim()) {
    const rows = data.tsv.trim().split(/\r?\n/);
    const words = [];
    for (const row of rows.slice(1)) {
      const columns = row.split('\t');
      if (columns.length < 12 || columns[0] !== '5') continue; // 5 = word level
      const text = columns.slice(11).join('\t').trim();
      const left = Number(columns[6]), top = Number(columns[7]);
      const width = Number(columns[8]), height = Number(columns[9]);
      const confidence = Number(columns[10]);
      if (!text || ![left, top, width, height, confidence].every(Number.isFinite)) continue;
      words.push({ text, confidence, bbox: { x0:left, y0:top, x1:left+width, y1:top+height } });
    }
    return words;
  }

  // Tartalék a régebbi Tesseract.js kimeneti formátumokhoz.
  if (Array.isArray(data.words) && data.words.length) return data.words;
  const words = [];
  for (const block of (data.blocks || [])) {
    for (const paragraph of (block.paragraphs || [])) {
      for (const line of (paragraph.lines || [])) {
        for (const word of (line.words || [])) words.push(word);
      }
    }
  }
  return words;
}
function getDateWords(data) {
  const items = [];
  for (const word of extractWords(data)) {
    const token = String(word.text || '').trim().replace(/[|.,;:]/g,'');
    if (!/^\d{1,2}$/.test(token)) continue;
    const day = Number(token), conf = Number(word.confidence || 0);
    if (day < 1 || day > 31 || conf < 35 || !word.bbox) continue;
    const b = word.bbox;
    items.push({day, x:(b.x0+b.x1)/2, y:(b.y0+b.y1)/2, conf});
  }
  const byDay = new Map();
  for (const item of items) if (!byDay.has(item.day) || item.conf > byDay.get(item.day).conf) byDay.set(item.day,item);
  return [...byDay.values()];
}
function isColoredTile(canvas, xCenter, rowCenter) {
  const x0 = Math.max(0, Math.floor(xCenter - 68)), x1 = Math.min(canvas.width, Math.ceil(xCenter + 68));
  const y0 = Math.max(0, Math.floor(rowCenter + 5)), y1 = Math.min(canvas.height, Math.ceil(rowCenter + 100));
  if (x1 <= x0 || y1 <= y0) return false;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  const pixels = ctx.getImageData(x0,y0,x1-x0,y1-y0).data;
  let saturated = 0, total = 0;
  for (let i=0; i<pixels.length; i+=4) {
    const r=pixels[i]/255, g=pixels[i+1]/255, b=pixels[i+2]/255;
    const max=Math.max(r,g,b), min=Math.min(r,g,b);
    const saturation=max===0?0:(max-min)/max;
    if (saturation > 30/255) saturated++;
    total++;
  }
  return total > 0 && saturated/total >= .30;
}
function cropCell(canvas, xCenter, rowCenter) {
  const xa=Math.max(0,Math.floor(xCenter-68)), xb=Math.min(canvas.width,Math.ceil(xCenter+68));
  const ya=Math.max(0,Math.floor(rowCenter+42)), yb=Math.min(canvas.height,Math.floor(rowCenter+108));
  const crop=document.createElement('canvas');
  crop.width=Math.max(1,(xb-xa)*3); crop.height=Math.max(1,(yb-ya)*3);
  crop.getContext('2d').drawImage(canvas,xa,ya,Math.max(1,xb-xa),Math.max(1,yb-ya),0,0,crop.width,crop.height);
  return crop;
}
async function readShiftCell(ocr, canvas, xCenter, rowCenter) {
  if (!isColoredTile(canvas,xCenter,rowCenter)) return {raw:'',label:null,match:0,ocrConfidence:0};
  const crop=cropCell(canvas,xCenter,rowCenter);
  let data=await recognizeText(ocr,crop,7);
  let raw=(data.text||'').trim();
  if (!raw) {
    const ctx=crop.getContext('2d',{willReadFrequently:true});
    const image=ctx.getImageData(0,0,crop.width,crop.height);
    const px=image.data;
    for(let i=0;i<px.length;i+=4){
      const gray=.299*px[i]+.587*px[i+1]+.114*px[i+2];
      const enhanced=Math.max(0,Math.min(255,(gray-105)*1.65+128));
      px[i]=px[i+1]=px[i+2]=enhanced;
    }
    ctx.putImageData(image,0,0);
    data=await recognizeText(ocr,crop,7); raw=(data.text||'').trim();
  }
  const match=canonicalLabel(raw);
  return {raw,label:match.label,match:match.score,ocrConfidence:Number(data.confidence||0)/100};
}

async function runRecognition() {
  if (!selectedFile) return;
  $('recognizeBtn').disabled=true; $('resultPanel').hidden=true;
  try {
    setProgress(2,'Kép betöltése…');
    const year=Number($('yearInput').value);
    if (!Number.isInteger(year) || year<2000 || year>2100) throw new Error('Adj meg egy érvényes évet.');
    const image=await loadImage(selectedFile);
    const canvas=canvasFromImage(image);
    const ocr=await getWorker();
    const month=Number($('monthInput').value);
    if (!Number.isInteger(month) || month<1 || month>12) throw new Error('Válassz ki egy érvényes hónapot.');
    setProgress(15,'Naptárnapok keresése…');
    const dateData=await recognizeText(ocr,canvas,11);
    const dates=getDateWords(dateData);
    if (dates.length<20) throw new Error(`Csak ${dates.length} dátumszámot ismertem fel; a rács nem elég megbízható.`);
    const xs=cluster(dates.map(d=>d.x),60), ys=cluster(dates.map(d=>d.y),70);
    if (xs.length!==7 || ys.length<4) throw new Error(`Nem stabil a naptárrács (oszlopok: ${xs.length}, sorok: ${ys.length}).`);
    const count=daysInMonth(year,month);
    const recognizedDays=new Set(dates.map(d=>d.day));
    const firstWeekday=(new Date(Date.UTC(year,month-1,1)).getUTCDay()+6)%7;
    const events=[], review=[], warnings=[];
    for(let day=1;day<=count;day++){
      const index=firstWeekday+day-1, row=Math.floor(index/7), col=index%7;
      if(row>=ys.length) { warnings.push(`A(z) ${day}. nap cellájának sora nem található.`); continue; }
      const xCenter=xs[col]-29, rowCenter=ys[row];
      const colored=isColoredTile(canvas,xCenter,rowCenter);
      if(!recognizedDays.has(day)) {
        if(colored) warnings.push(`A(z) ${day}. nap dátumszáma nem olvasható, de a cella színes – ellenőrizd.`);
        continue;
      }
      const result=await readShiftCell(ocr,canvas,xCenter,rowCenter);
      if(result.label){
        events.push({date:dateParts(year,month,day),shift:result.label,raw:result.raw,ocrConfidence:result.ocrConfidence,matchScore:result.match});
      } else if(result.raw.trim()) {
        review.push({date:dateParts(year,month,day),raw:result.raw,ocrConfidence:result.ocrConfidence,matchScore:result.match});
      }
      setProgress(80 + day/count*18,`Cellák vizsgálata: ${day}/${count}`);
    }
    const missing=[...Array(count)].map((_,i)=>i+1).filter(d=>!recognizedDays.has(d));
    if(missing.length) warnings.push(`Nem olvasható dátumszám(ok): ${missing.join(', ')}. Az üres cellák önmagukban nem jelentenek elveszett műszakot.`);
    if(review.length) warnings.push(`${review.length} színes cellában a műszakfelirat nem volt biztosan azonosítható.`);
    if(!events.length) warnings.push('Nem találtam felismert műszakot.');
    recognizedEvents=events;
    renderResults({events,review,warnings,year,month,missing});
    setProgress(100,'Feldolgozás kész.');
  } catch(error) {
    setProgress(100,`Hiba: ${error.message}`);
  } finally { $('recognizeBtn').disabled=!selectedFile; }
}
function renderResults(result) {
  $('resultPanel').hidden=false;
  $('resultSummary').textContent=`${result.year}. ${result.month}. hónap · ${result.events.length} felismert műszak · ${result.review.length} bizonytalan cella`;
  const needsReview=result.review.length>0 || result.warnings.some(w=>w.includes('színes'));
  const badge=$('statusBadge'); badge.textContent=needsReview?'Ellenőrzés szükséges':'Felismert – ellenőrizd'; badge.className=`status-badge ${needsReview?'':'ok'}`;
  const warnings=$('warnings');
  warnings.hidden=result.warnings.length===0;
  warnings.innerHTML=result.warnings.map(w=>`<div>• ${escapeHtml(w)}</div>`).join('');
  const body=$('eventsBody'); body.innerHTML='';
  for(const event of result.events){
    const tr=document.createElement('tr');
    const values=[event.date,event.shift,event.raw,`${Math.round(event.ocrConfidence*100)}%`];
    for(const value of values){const td=document.createElement('td');td.textContent=value;tr.appendChild(td);}
    body.appendChild(tr);
  }
  for(const item of result.review){
    const tr=document.createElement('tr');tr.className='review-row';
    for(const value of [item.date,'ELLENŐRIZENDŐ',item.raw,`${Math.round(item.ocrConfidence*100)}%`]){const td=document.createElement('td');td.textContent=value;tr.appendChild(td);}
    body.appendChild(tr);
  }
  $('downloadIcs').disabled=result.events.length===0 || result.review.length>0;
}
function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function icsEscape(value){return String(value).replace(/\\/g,'\\\\').replace(/;/g,'\\;').replace(/,/g,'\\,').replace(/\n/g,'\\n');}
function downloadIcs(){
  if(!recognizedEvents.length)return;
  const now=new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//CalendarAutomation//HU','CALSCALE:GREGORIAN','X-WR-CALNAME:Műszakok'];
  for(const event of [...recognizedEvents].sort((a,b)=>a.date.localeCompare(b.date))){
    const start=event.date.replace(/-/g,'');
    const endDate=new Date(`${event.date}T00:00:00Z`);endDate.setUTCDate(endDate.getUTCDate()+1);
    const end=`${endDate.getUTCFullYear()}${String(endDate.getUTCMonth()+1).padStart(2,'0')}${String(endDate.getUTCDate()).padStart(2,'0')}`;
    const uid=`${event.date}-${cleanToken(event.shift)}@calendar-automation.local`;
    lines.push('BEGIN:VEVENT',`UID:${uid}`,`DTSTAMP:${now}`,`DTSTART;VALUE=DATE:${start}`,`DTEND;VALUE=DATE:${end}`,`SUMMARY:${icsEscape(event.shift)}`,'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const blob=new Blob([lines.join('\r\n')+'\r\n'],{type:'text/calendar;charset=utf-8'});
  const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='muszakok.ics';a.click();URL.revokeObjectURL(url);
}
