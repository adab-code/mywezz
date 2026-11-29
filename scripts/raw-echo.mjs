// Niño usado por `npm run test:input`: informa de los bytes exactos que recibe.
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("RAW-READY\r\n");
process.stdin.on("data", (b) => {
  process.stdout.write("HEX:" + b.toString("hex").toUpperCase() + "\r\n");
});
setInterval(() => {}, 1000);
