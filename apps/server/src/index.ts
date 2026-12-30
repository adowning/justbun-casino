import { createServer } from '@justbun/api';

const rawPort = process.env.PORT;
const port = rawPort ? Number(rawPort) : 8080;
const server = createServer({ port });
console.log(`justbun server listening on :${server.port}`);
