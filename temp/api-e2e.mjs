import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.API_TOKEN;

assert.ok(BASE_URL, "Set BASE_URL explicitly to the API endpoint to test");
assert.ok(TOKEN, "Set API_TOKEN to authenticate API requests");
const BUCKET = process.env.BUCKET || "R2";
const RUN_ID = process.env.RUN_ID || `api-e2e-${Date.now()}`;
const PREFIX = `temp/${RUN_ID}/`;

const headers = {
	Authorization: `Bearer ${TOKEN}`,
};

const createdKeys = new Set();
const createdShares = new Set();

function b64(value) {
	return Buffer.from(value, "utf8").toString("base64");
}

function enc(value) {
	return encodeURIComponent(value);
}

function api(path) {
	return `${BASE_URL}${path}`;
}

async function readBody(response) {
	const text = await response.text();
	if (!text) {
		return "";
	}

	const type = response.headers.get("content-type") || "";
	if (type.includes("application/json")) {
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}

	return text;
}

async function request(method, path, options = {}) {
	const reqHeaders = new Headers(headers);
	for (const [key, value] of Object.entries(options.headers || {})) {
		reqHeaders.set(key, value);
	}

	let body = options.body;
	if (
		body &&
		typeof body === "object" &&
		!(body instanceof ArrayBuffer) &&
		!(body instanceof Blob) &&
		!(body instanceof FormData) &&
		!(body instanceof Uint8Array)
	) {
		reqHeaders.set(
			"content-type",
			reqHeaders.get("content-type") || "application/json",
		);
		body = JSON.stringify(body);
	}

	return fetch(api(path), {
		method,
		headers: reqHeaders,
		body,
	});
}

async function expectResponse(
	name,
	method,
	path,
	expectedStatus,
	options = {},
) {
	const response = await request(method, path, options);
	const body = method === "HEAD" ? "" : await readBody(response);
	assert.equal(
		response.status,
		expectedStatus,
		`${name}: expected HTTP ${expectedStatus}, got ${response.status}: ${
			typeof body === "string" ? body : JSON.stringify(body)
		}`,
	);

	if (options.expect) {
		await options.expect({ response, body });
	}

	console.log(`PASS ${name}`);
	return { response, body };
}

async function expectUnauthorized() {
	const response = await fetch(api("/api/server/config"));
	const body = await readBody(response);
	assert.equal(
		response.status,
		401,
		`unauthorized check expected 401, got ${response.status}: ${body}`,
	);
	console.log("PASS auth required without token");
}

async function uploadLegacy(
	key,
	content,
	contentType = "text/plain; charset=utf-8",
) {
	createdKeys.add(key);
	return expectResponse(
		`legacy upload ${key}`,
		"POST",
		`/api/buckets/${BUCKET}/upload?key=${enc(b64(key))}`,
		200,
		{
			headers: { "content-type": contentType },
			body: content,
			expect: ({ body }) => {
				assert.equal(body.key, key);
				assert.equal(body.size, Buffer.byteLength(content));
			},
		},
	);
}

async function deleteLegacy(key) {
	return expectResponse(
		`legacy delete ${key}`,
		"POST",
		`/api/buckets/${BUCKET}/delete`,
		200,
		{
			body: { key: b64(key) },
			expect: ({ body }) => assert.deepEqual(body, { success: true }),
		},
	);
}

async function cleanup() {
	for (const shareId of [...createdShares].reverse()) {
		await request("DELETE", `/api/buckets/${BUCKET}/share/${shareId}`).catch(
			() => undefined,
		);
		await request(
			"DELETE",
			`/api/share?id=${enc(shareId)}&bucket=${enc(BUCKET)}`,
		).catch(() => undefined);
	}

	for (const key of [...createdKeys].reverse()) {
		await request(
			"POST",
			`/api/buckets/${BUCKET}/${enc(b64(key))}/public-access`,
			{
				body: { access: "inherit" },
			},
		).catch(() => undefined);
		await request("POST", "/api/public-access", {
			body: { bucket: BUCKET, path: key, access: "inherit" },
		}).catch(() => undefined);
		await request("POST", `/api/buckets/${BUCKET}/delete`, {
			body: { key: b64(key) },
		}).catch(() => undefined);
		await request("POST", "/api/delete", {
			body: { bucket: BUCKET, path: key },
		}).catch(() => undefined);
	}
}

async function main() {
	console.log(`Base URL: ${BASE_URL}`);
	console.log(`Bucket: ${BUCKET}`);
	console.log(`Test prefix: ${PREFIX}`);

	await expectUnauthorized();

	await expectResponse("OPTIONS", "OPTIONS", "/api/server/config", 204);

	await expectResponse("server config", "GET", "/api/server/config", 200, {
		expect: ({ body }) => {
			assert.equal(body.config.readonly, false);
			assert.equal(body.auth.type, "api-token");
			assert.ok(body.buckets.some((bucket) => bucket.name === BUCKET));
		},
	});

	await expectResponse("simple config", "GET", "/api/config", 200, {
		expect: ({ body }) => assert.equal(body.success, true),
	});

	const legacyKey = `${PREFIX}legacy-object.txt`;
	const legacyCopyKey = `${PREFIX}legacy-copy.txt`;
	const legacyMoveKey = `${PREFIX}legacy-moved.txt`;
	const legacyFolderKey = `${PREFIX}legacy-folder/`;
	const legacyMetaKey = `${PREFIX}legacy-meta.json`;
	const legacyShareKey = `${PREFIX}legacy-share.txt`;
	const legacyMultipartKey = `${PREFIX}legacy-multipart.txt`;

	await uploadLegacy(legacyKey, "legacy hello");
	await uploadLegacy(
		legacyMetaKey,
		JSON.stringify({ ok: true }),
		"application/json",
	);
	await uploadLegacy(legacyShareKey, "share me");

	await expectResponse(
		"legacy list prefix",
		"GET",
		`/api/buckets/${BUCKET}?prefix=${enc(b64(PREFIX))}&delimiter=/`,
		200,
		{
			expect: ({ body }) => {
				assert.ok(Array.isArray(body.objects));
				assert.ok(body.objects.some((object) => object.key === legacyKey));
			},
		},
	);

	await expectResponse(
		"legacy get object",
		"GET",
		`/api/buckets/${BUCKET}/${enc(b64(legacyKey))}`,
		200,
		{
			expect: async ({ response, body }) => {
				assert.equal(body, "legacy hello");
				assert.equal(response.headers.get("content-length"), "12");
			},
		},
	);

	await expectResponse(
		"legacy head object",
		"HEAD",
		`/api/buckets/${BUCKET}/${enc(b64(legacyKey))}`,
		200,
	);

	await expectResponse(
		"legacy get head object",
		"GET",
		`/api/buckets/${BUCKET}/${enc(b64(legacyKey))}/head`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.key, legacyKey);
				assert.equal(body.size, 12);
			},
		},
	);

	await expectResponse(
		"legacy metadata",
		"POST",
		`/api/buckets/${BUCKET}/${enc(b64(legacyMetaKey))}`,
		200,
		{
			body: {
				customMetadata: { suite: "api-e2e", runId: RUN_ID },
				httpMetadata: {
					contentType: "application/json",
					cacheControl: "max-age=60",
				},
			},
			expect: ({ body }) => assert.equal(body.key, legacyMetaKey),
		},
	);

	createdKeys.add(legacyFolderKey);
	await expectResponse(
		"legacy create folder",
		"POST",
		`/api/buckets/${BUCKET}/folder`,
		200,
		{
			body: { key: b64(legacyFolderKey) },
			expect: ({ body }) => assert.equal(body.key, legacyFolderKey),
		},
	);

	createdKeys.add(legacyCopyKey);
	await expectResponse(
		"legacy copy",
		"POST",
		`/api/buckets/${BUCKET}/copy`,
		200,
		{
			body: { sourceKey: b64(legacyKey), destinationKey: b64(legacyCopyKey) },
			expect: ({ body }) => assert.equal(body.key, legacyCopyKey),
		},
	);

	createdKeys.add(legacyMoveKey);
	await expectResponse(
		"legacy move",
		"POST",
		`/api/buckets/${BUCKET}/move`,
		200,
		{
			body: { oldKey: b64(legacyCopyKey), newKey: b64(legacyMoveKey) },
			expect: ({ body }) => assert.equal(body.key, legacyMoveKey),
		},
	);
	createdKeys.delete(legacyCopyKey);

	await expectResponse(
		"legacy set public access",
		"POST",
		`/api/buckets/${BUCKET}/${enc(b64(legacyShareKey))}/public-access`,
		200,
		{
			body: { access: "public" },
			expect: ({ body }) => assert.equal(body.effectiveAccess, "public"),
		},
	);

	await expectResponse(
		"legacy get public access",
		"GET",
		`/api/buckets/${BUCKET}/${enc(b64(legacyShareKey))}/public-access`,
		200,
		{
			expect: ({ body }) => assert.equal(body.effectiveAccess, "public"),
		},
	);

	await expectResponse(
		"public object direct get",
		"GET",
		`/${legacyShareKey}`,
		200,
		{
			expect: ({ body }) => assert.equal(body, "share me"),
		},
	);

	await expectResponse(
		"legacy set public inherit",
		"POST",
		`/api/buckets/${BUCKET}/${enc(b64(legacyShareKey))}/public-access`,
		200,
		{
			body: { access: "inherit" },
			expect: ({ body }) => assert.equal(body.effectiveAccess, "private"),
		},
	);

	const legacyShare = await expectResponse(
		"legacy create share",
		"POST",
		`/api/buckets/${BUCKET}/${enc(b64(legacyShareKey))}/share`,
		200,
		{
			body: { expiresIn: 300, password: "pw", maxDownloads: 3 },
			expect: ({ body }) => {
				assert.equal(typeof body.shareId, "string");
				assert.ok(body.shareUrl.includes(`/share/${body.shareId}`));
			},
		},
	);
	const legacyShareId = legacyShare.body.shareId;
	createdShares.add(legacyShareId);

	await expectResponse(
		"legacy list shares",
		"GET",
		`/api/buckets/${BUCKET}/shares`,
		200,
		{
			expect: ({ body }) => {
				const share = body.shares.find(
					(item) => item.shareId === legacyShareId,
				);
				assert.ok(share);
				assert.equal(share.key, legacyShareKey);
				assert.equal(share.hasPassword, true);
			},
		},
	);

	await expectResponse(
		"public share requires password",
		"GET",
		`/share/${legacyShareId}`,
		401,
	);
	await expectResponse(
		"public share with password",
		"GET",
		`/share/${legacyShareId}?password=pw`,
		200,
		{
			expect: ({ body }) => assert.equal(body, "share me"),
		},
	);

	await expectResponse(
		"legacy delete share",
		"DELETE",
		`/api/buckets/${BUCKET}/share/${legacyShareId}`,
		200,
		{
			expect: ({ body }) => assert.deepEqual(body, { success: true }),
		},
	);
	createdShares.delete(legacyShareId);

	const createUpload = await expectResponse(
		"legacy multipart create",
		"POST",
		`/api/buckets/${BUCKET}/multipart/create?key=${enc(b64(legacyMultipartKey))}`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.key, legacyMultipartKey);
				assert.equal(typeof body.uploadId, "string");
			},
		},
	);
	createdKeys.add(legacyMultipartKey);

	const uploadPart = await expectResponse(
		"legacy multipart upload part",
		"POST",
		`/api/buckets/${BUCKET}/multipart/upload?key=${enc(b64(legacyMultipartKey))}&uploadId=${enc(createUpload.body.uploadId)}&partNumber=1`,
		200,
		{
			headers: { "content-type": "application/octet-stream" },
			body: "multipart body",
			expect: ({ body }) => {
				assert.equal(body.partNumber, 1);
				assert.equal(typeof body.etag, "string");
			},
		},
	);

	await expectResponse(
		"legacy multipart complete",
		"POST",
		`/api/buckets/${BUCKET}/multipart/complete`,
		200,
		{
			body: {
				key: b64(legacyMultipartKey),
				uploadId: createUpload.body.uploadId,
				parts: [{ partNumber: 1, etag: uploadPart.body.etag }],
			},
			expect: ({ body }) => assert.equal(body.success, true),
		},
	);

	await expectResponse(
		"legacy multipart get",
		"GET",
		`/api/buckets/${BUCKET}/${enc(b64(legacyMultipartKey))}`,
		200,
		{
			expect: ({ body }) => assert.equal(body, "multipart body"),
		},
	);

	await expectResponse(
		"legacy missing object",
		"GET",
		`/api/buckets/${BUCKET}/${enc(b64(`${PREFIX}missing.txt`))}`,
		404,
	);
	await expectResponse(
		"legacy invalid bucket",
		"GET",
		"/api/buckets/DOES_NOT_EXIST",
		500,
	);

	const simpleKey = `${PREFIX}simple-object.txt`;
	const simpleCopyKey = `${PREFIX}simple-copy.txt`;
	const simpleMoveKey = `${PREFIX}simple-moved.txt`;
	const simpleFolderKey = `${PREFIX}simple-folder/`;
	const simpleMultipartKey = `${PREFIX}simple-form-upload.txt`;
	const simpleShareKey = `${PREFIX}simple-share.txt`;

	createdKeys.add(simpleKey);
	await expectResponse(
		"simple upload raw",
		"POST",
		`/api/upload?bucket=${enc(BUCKET)}&path=${enc(simpleKey)}`,
		200,
		{
			headers: { "content-type": "text/plain" },
			body: "simple hello",
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.key, simpleKey);
			},
		},
	);

	await expectResponse(
		"simple list prefix",
		"GET",
		`/api/list?bucket=${enc(BUCKET)}&prefix=${enc(PREFIX)}&include=httpMetadata`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.ok(body.data.objects.some((object) => object.key === simpleKey));
			},
		},
	);

	await expectResponse(
		"simple get file",
		"GET",
		`/api/file?bucket=${enc(BUCKET)}&path=${enc(simpleKey)}`,
		200,
		{
			expect: ({ body }) => assert.equal(body, "simple hello"),
		},
	);

	await expectResponse("simple metadata", "POST", "/api/metadata", 200, {
		body: {
			bucket: BUCKET,
			path: simpleKey,
			customMetadata: { suite: "api-e2e" },
			httpMetadata: { contentType: "text/plain; charset=utf-8" },
		},
		expect: ({ body }) => assert.equal(body.success, true),
	});

	createdKeys.add(simpleFolderKey);
	await expectResponse("simple create folder", "POST", "/api/folder", 200, {
		body: { bucket: BUCKET, path: simpleFolderKey },
		expect: ({ body }) => {
			assert.equal(body.success, true);
			assert.equal(body.data.key, simpleFolderKey);
		},
	});

	createdKeys.add(simpleCopyKey);
	await expectResponse("simple copy", "POST", "/api/copy", 200, {
		body: { bucket: BUCKET, from: simpleKey, to: simpleCopyKey },
		expect: ({ body }) => assert.equal(body.success, true),
	});

	createdKeys.add(simpleMoveKey);
	await expectResponse("simple move", "POST", "/api/move", 200, {
		body: { bucket: BUCKET, from: simpleCopyKey, to: simpleMoveKey },
		expect: ({ body }) => assert.equal(body.success, true),
	});
	createdKeys.delete(simpleCopyKey);

	const form = new FormData();
	form.append("bucket", BUCKET);
	form.append("path", simpleMultipartKey);
	form.append("customMetadata", JSON.stringify({ suite: "api-e2e-form" }));
	form.append(
		"files",
		new Blob(["form upload"], { type: "text/plain" }),
		"form-upload.txt",
	);
	createdKeys.add(simpleMultipartKey);
	await expectResponse(
		"simple upload multipart form",
		"POST",
		"/api/upload",
		200,
		{
			body: form,
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.uploaded[0].key, simpleMultipartKey);
			},
		},
	);

	await expectResponse(
		"simple public access set",
		"POST",
		"/api/public-access",
		200,
		{
			body: { bucket: BUCKET, path: simpleKey, access: "public" },
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.effectiveAccess, "public");
			},
		},
	);

	await expectResponse(
		"simple public access get",
		"GET",
		`/api/public-access?bucket=${enc(BUCKET)}&path=${enc(simpleKey)}`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.effectiveAccess, "public");
			},
		},
	);

	await expectResponse(
		"simple public access inherit",
		"POST",
		"/api/public-access",
		200,
		{
			body: { bucket: BUCKET, path: simpleKey, access: "inherit" },
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.effectiveAccess, "private");
			},
		},
	);

	createdKeys.add(simpleShareKey);
	await expectResponse(
		"simple upload share target",
		"POST",
		`/api/upload?bucket=${enc(BUCKET)}&path=${enc(simpleShareKey)}`,
		200,
		{
			headers: { "content-type": "text/plain" },
			body: "simple share",
			expect: ({ body }) => assert.equal(body.success, true),
		},
	);

	const simpleShare = await expectResponse(
		"simple create share",
		"POST",
		"/api/share",
		200,
		{
			body: { bucket: BUCKET, path: simpleShareKey, expiresIn: 300 },
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(typeof body.data.shareId, "string");
			},
		},
	);
	const simpleShareId = simpleShare.body.data.shareId;
	createdShares.add(simpleShareId);

	await expectResponse(
		"simple list shares",
		"GET",
		`/api/shares?bucket=${enc(BUCKET)}`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.ok(
					body.data.shares.some((share) => share.shareId === simpleShareId),
				);
			},
		},
	);

	await expectResponse(
		"simple public share get",
		"GET",
		`/share/${simpleShareId}`,
		200,
		{
			expect: ({ body }) => assert.equal(body, "simple share"),
		},
	);

	await expectResponse(
		"simple delete share",
		"DELETE",
		`/api/share?bucket=${enc(BUCKET)}&id=${enc(simpleShareId)}`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.shareId, simpleShareId);
			},
		},
	);
	createdShares.delete(simpleShareId);

	await expectResponse(
		"simple missing file",
		"GET",
		`/api/file?bucket=${enc(BUCKET)}&path=${enc(`${PREFIX}missing.txt`)}`,
		404,
	);
	await expectResponse(
		"simple invalid folder body",
		"POST",
		"/api/folder",
		400,
		{
			body: { bucket: BUCKET },
		},
	);

	await expectResponse(
		"email send unavailable",
		"POST",
		"/api/emails/send",
		200,
		{
			body: {
				subject: "api e2e",
				from: { email: "sender@example.com", name: "Sender" },
				to: [{ email: "receiver@example.com", name: "Receiver" }],
				content: { "text/plain": "test" },
			},
			expect: ({ body }) =>
				assert.deepEqual(body, { success: false, error: "unavailable" }),
		},
	);

	await deleteLegacy(legacyKey);
	await deleteLegacy(legacyMetaKey);
	await deleteLegacy(legacyShareKey);
	await deleteLegacy(legacyMoveKey);
	await deleteLegacy(legacyFolderKey);
	await deleteLegacy(legacyMultipartKey);
	createdKeys.delete(legacyKey);
	createdKeys.delete(legacyMetaKey);
	createdKeys.delete(legacyShareKey);
	createdKeys.delete(legacyMoveKey);
	createdKeys.delete(legacyFolderKey);
	createdKeys.delete(legacyMultipartKey);

	for (const key of [
		simpleKey,
		simpleMoveKey,
		simpleFolderKey,
		simpleMultipartKey,
		simpleShareKey,
	]) {
		await expectResponse(`simple delete ${key}`, "POST", "/api/delete", 200, {
			body: { bucket: BUCKET, path: key },
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.deleted, true);
			},
		});
		createdKeys.delete(key);
	}

	await expectResponse(
		"post-cleanup prefix empty",
		"GET",
		`/api/list?bucket=${enc(BUCKET)}&prefix=${enc(PREFIX)}`,
		200,
		{
			expect: ({ body }) => {
				assert.equal(body.success, true);
				assert.equal(body.data.objects.length, 0);
			},
		},
	);

	console.log("ALL API E2E TESTS PASSED");
}

main()
	.catch(async (error) => {
		console.error(error);
		process.exitCode = 1;
	})
	.finally(async () => {
		await cleanup();
	});
