export interface Env {
	MY_BUCKET: R2Bucket;
	API_SECRET?: string;
	CLOUDFLARE_ACCOUNT_ID: string;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// --- NOVA ROTA DE LEITURA (GET) ---
		// Permite testar no navegador: http://localhost:8787/whatsapp/nome-do-arquivo.jpg
		if (request.method === 'GET') {
			// Remove a barra inicial para pegar a chave (ex: /whatsapp/123.jpg -> whatsapp/123.jpg)
			const key = url.pathname.slice(1);

			if (!key) return new Response('Key not found', { status: 400 });

			// Busca no R2
			const object = await env.MY_BUCKET.get(key);

			if (!object) {
				return new Response('Object Not Found', { status: 404 });
			}

			const headers = new Headers();
			object.writeHttpMetadata(headers);
			headers.set('etag', object.httpEtag);

			return new Response(object.body, {
				headers,
			});
		}

		if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

		const auth = request.headers.get('Authorization');
		if (env.API_SECRET && auth !== `Bearer ${env.API_SECRET}`) {
			return new Response('Unauthorized', { status: 401 });
		}

		try {
			const body = await request.json() as any;
			const { mediaUrl, messageId, metaToken, callbackUrl, originalName } = body;

			if (!mediaUrl || !messageId) {
				return new Response(JSON.stringify({ error: 'Missing parameters' }), { status: 400 });
			}

			// Baixar da Meta
			const metaResponse = await fetch(mediaUrl, {
				headers: { 'Authorization': `Bearer ${metaToken}` }
			});

			if (!metaResponse.ok) {
				throw new Error(`Erro Meta: ${metaResponse.status}`);
			}

			const contentType = metaResponse.headers.get('content-type') || 'application/octet-stream';

			// --- LÓGICA DE EXTENSÃO MELHORADA ---
			const getExtension = (mime: string, name?: string): string => {
				// 1. Se tiver nome original, confia na extensão dele (Melhor para Excel/Doc)
				if (name && name.includes('.')) {
					const parts = name.split('.');
					const ext = parts[parts.length - 1].toLowerCase().trim();
					// Filtro básico de segurança para não aceitar scripts
					if (ext && !['exe', 'sh', 'bat', 'php', 'js'].includes(ext)) {
						return ext;
					}
				}

				// 2. Mapa de MIME types expandido
				const types: Record<string, string> = {
					'application/pdf': 'pdf',
					'application/msword': 'doc',
					'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
					'application/vnd.ms-excel': 'xls',
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
					'application/vnd.ms-powerpoint': 'ppt',
					'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
					'image/jpeg': 'jpg',
					'image/png': 'png',
					'image/webp': 'webp',
					'video/mp4': 'mp4',
					'audio/mpeg': 'mp3',
					'audio/ogg': 'ogg',
					'audio/aac': 'aac',
					'audio/mp4': 'm4a',
					'text/plain': 'txt',
					'text/csv': 'csv'
				};

				const cleanMime = mime.split(';')[0].trim().toLowerCase();
				return types[cleanMime] || 'bin';
			};

			const extension = getExtension(contentType, originalName);
			const fileUuid = crypto.randomUUID();
			const fileName = `whatsapp/${fileUuid}.${extension}`;
			// -------------------------------------

			const fileBuffer = await metaResponse.arrayBuffer();

			await env.MY_BUCKET.put(fileName, fileBuffer, {
				httpMetadata: { contentType }
			});

			const publicUrl = `https://pub-${env.CLOUDFLARE_ACCOUNT_ID}.r2.dev/${fileName}`;

			if (callbackUrl) {
				ctx.waitUntil(
					fetch(callbackUrl, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'Authorization': `Bearer ${env.API_SECRET}`
						},
						body: JSON.stringify({
							messageId,
							status: 'COMPLETED',
							publicUrl,
							fileName
						})
					}).catch(err => console.error(err))
				);
			}

			return new Response(JSON.stringify({ success: true, file: fileName, publicUrl }), {
				headers: { 'Content-Type': 'application/json' }
			});

		} catch (err: any) {
			return new Response(JSON.stringify({ error: err.message }), { status: 500 });
		}
	},
} satisfies ExportedHandler<Env>;