const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 9000;

app.use(cors());

const pmtilesFile = path.join(__dirname, 'bluemarsh_decoded.pmtiles');

if (!fs.existsSync(pmtilesFile)) {
  console.error(`PMTiles file not found: ${pmtilesFile}`);
  process.exit(1);
}

// Serve PMTiles file with range request support
app.get('/:filename', (req, res) => {
  const filename = req.params.filename;
  if (filename !== 'bluemarsh_decoded.pmtiles') {
    return res.status(404).send('Not found');
  }

  const stats = fs.statSync(pmtilesFile);
  const fileSize = stats.size;

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Accept-Ranges', 'bytes');

  // Handle range requests
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', end - start + 1);

    fs.createReadStream(pmtilesFile, { start, end }).pipe(res);
  } else {
    res.setHeader('Content-Length', fileSize);
    fs.createReadStream(pmtilesFile).pipe(res);
  }
});

const server = app.listen(PORT, () => {
  console.log(`PMTiles server running on http://localhost:${PORT}`);
  console.log(`Serving: http://localhost:${PORT}/bluemarsh_decoded.pmtiles`);
  console.log(`File: ${pmtilesFile}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use`);
  } else {
    console.error('Server error:', err);
  }
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  process.exit(1);
});
