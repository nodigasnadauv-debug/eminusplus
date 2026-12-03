const fs = require('fs');  
const path = require('path');  
const { spawn } = require('child_process');  
const ROOT = 'C:\\Users\\Yezer\\Documents\\GitHub\\eminusplus';  
const checkerPath = path.join(ROOT, 'tools', 'check-relay.mjs');  
const checkerContent = fs.readFileSync(checkerPath, 'utf8');  
  
function createTestChecker(workerFile) {  
  return checkerContent.replace('const files = {', 'const files = {' + '\\n' + '  worker: ' + JSON.stringify(workerFile) + ',');  
}  
  
const tempDir = path.join(ROOT, 'tmp_leaks');  
const leakFiles = ['worker_leak_json.js', 'worker_leak_console.js'];  
  
async function runTest(leakFile) {  
  const workerFile = path.join(tempDir, leakFile);  
  const testChecker = createTestChecker(workerFile);  
  const testCheckerPath = path.join(tempDir, 'check_' + leakFile);  
  fs.writeFileSync(testCheckerPath, testChecker);  
  return new Promise((resolve) = 
    const proc = spawn('node', [testCheckerPath], { cwd: ROOT });  
    let output = '';  
    proc.stdout.on('data', d = += d.toString());  
    proc.stderr.on('data', d = += d.toString());  
    proc.on('close', code = 
      console.log('=== ' + leakFile + ' ===');  
      console.log('Exit code:', code);  
      console.log(output);  
      console.log();  
      resolve({ leakFile, code, output });  
    });  
  });  
}  
  
async function main() {  
  for (const leakFile of leakFiles) {  
    await runTest(leakFile);  
  }  
}  
main().catch(console.error); 
