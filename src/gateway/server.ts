function respondJson(res: http.ServerResponse, status: number, body: Json): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

async function respondJson(res: http.ServerResponse, status: number, body: Json): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}
