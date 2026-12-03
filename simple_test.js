const fs = require('fs');  
const path = require('path');  
const ROOT = 'C:\\Users\\Yezer\\Documents\\GitHub\\eminusplus';  
const workerPath = path.join(ROOT, 'worker.js');  
const workerContent = fs.readFileSync(workerPath, 'utf8');  
const leakLine1 = 'return new Response(JSON.stringify({ ok: true, sent: true, key: wahaKey }), { headers: { ...cors, \" "Content-Type\: \application/json\ } });';  
const leakLine2 = '        console.log(wahaKey);';  
const p1 = /JSON\\.stringify\\([)]*\\bwahaKey\\b/;  
