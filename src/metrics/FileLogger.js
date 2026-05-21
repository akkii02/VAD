const fs = require('fs');
const path = require('path');

class FileLogger {
  constructor(logDir) {
    this.logDir = logDir;
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  currentFile() {
    const day = new Date().toISOString().slice(0, 10);
    return path.join(this.logDir, `vad-events-${day}.jsonl`);
  }

  write(type, message, details = {}) {
    const entry = { ts: new Date().toISOString(), type, message, details };
    fs.appendFile(this.currentFile(), `${JSON.stringify(entry)}\n`, (error) => {
      if (error) console.error('VAD file log failed:', error.message);
    });
    return entry;
  }

  latestPath() {
    return this.currentFile();
  }
}

module.exports = FileLogger;
