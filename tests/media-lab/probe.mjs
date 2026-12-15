import { control } from '../../shared/media-gateway.js';

export default {
	async fetch(request, env) {
		try {
			const result = await control({ control: env.TEST_URL, key: env.TEST_KEY }, { op: 'health' });
			return new Response(result.ok ? 'verified' : 'bad response');
		} catch (error) {
			return new Response(error.message, { status: 500 });
		}
	},
};
