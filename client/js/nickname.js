import { getCurrentLanguage } from './util.i18n.js';

// Short, standalone words for participant labels. Each language has its own pool.
const zh = `
松鼠 云雀 海獭 飞鱼 熊猫 白鲸 白鹭 海星 梅花鹿 海豚
赤狐 企鹅 雪豹 海鸥 蜂鸟 海豹 蓝鲸 斑马 浣熊 树懒
水豚 河狸 羚羊 蓝鹊 蝴蝶 天鹅 雀鹰 青蛙 孔雀 白兔
斑羚 刺猬 鸽子 海狮 猞猁 萤火虫 斑鸠 猫头鹰 蜻蜓 翠鸟
白马 雪貂 猎豹 小熊 水牛 灰狼 狮子 黄莺 金鱼 犀牛
驼鹿 红隼 龙猫 袋鼠 河马 小象 水母 丹顶鹤 海龟 大雁
猎鹰 鹦鹉 松鸦 乌鸫 金丝雀 海马 锦鲤 白鹇 喜鹊 金雕
雨燕 红雀 北极熊 独角兽 蜜蜂 沙猫 朱鹮 燕鸥 考拉 火烈鸟
海燕 麋鹿 鹈鹕 啄木鸟 大鲵 土拨鼠 雪兔 蓝鸟 骏马 海象
金蝉 蝈蝈 仙鹤 蟋蟀 白虎 田鼠 黑颈鹤 麦穗鱼 锦鸡 蝉鸣

苹果 梨子 芒果 桃子 樱桃 柠檬 青柠 柚子 橘子 柿子
西瓜 荔枝 蓝莓 山竹 蜜瓜 芭乐 红枣 莲雾 板栗 椰子
菠萝 草莓 葡萄 石榴 杨梅 金桔 榛子 腰果 核桃 柚木
杏仁 桂圆 山楂 李子 杨桃 枇杷 无花果 桑葚 开心果 橄榄
木瓜 黄桃 蔓越莓 榴莲 火龙果 猕猴桃 芒种 绿豆 红豆 花生
土豆 玉米 南瓜 冬瓜 莲藕 青笋 蘑菇 秋葵 洋葱 山药
麦田 稻谷 谷穗 燕麦 黑米 糯米 薏米 芋头 芝麻 黄豆
奶茶 抹茶 可可 咖啡 拿铁 果汁 苏打 豆浆 蜂蜜 冰茶
布丁 蛋挞 曲奇 华夫饼 面包 棉花糖 甜筒 果冻 薄饼 白糖
汤圆 米糕 粽子 烧麦 馒头 饺子 包子 甜甜圈 松饼 年糕

青松 银杏 水杉 榕树 白桦 枫叶 杨柳 雪松 木棉 竹林
香樟 梧桐 云杉 橡树 白杨 松果 绿萝 蕨叶 紫藤 翠竹
梅花 兰花 荷花 桂花 菊花 百合 水仙 茉莉 海棠 秋菊
杜鹃 牡丹 玫瑰 蔷薇 雏菊 铃兰 玉兰 桃花 山茶 芍药
莲蓬 鸢尾 樱花 紫荆 迎春 杏花 海芋 梨花 向日葵 木槿
栀子 丁香 睡莲 绣球 牵牛花 萱草 风信子 勿忘草 薰衣草 太阳花
青苔 蒲公英 芦苇 苜蓿 薄荷 迷迭香 百里香 艾草 香茅 芭蕉
石竹 扶桑 雪莲 瓜藤 蒲草 棕榈 苏铁 香柏 红杉 柳絮
花蕾 新芽 花瓣 花环 种子 落叶 藤蔓 树冠 枝头 稻香
花园 绿洲 牧场 森林 草原 田野 果园 松林 竹笋 芦荟

星河 月光 星云 极光 彗星 流星 月牙 星座 银河 皓月
晨星 北斗 金星 木星 水星 火星 土星 天王星 海王星 地球
日出 夕阳 晨曦 黎明 朝霞 落日 黄昏 晚霞 暮色 晨光
白云 蓝天 晴空 云海 云朵 天际 彩虹 长空 天幕 天空
清风 春雨 秋露 冬雪 海风 微光 细雨 雪花 冰晶 雨滴
霜花 雨露 彩霞 雾凇 晨雾 暖阳 日光 闪电 春雷 露珠
霞光 虹桥 晴雨 雪原 风铃 暮光 春分 小满 秋分 立夏
春天 盛夏 初秋 寒冬 谷雨 夏至 霜降 白露 小雪 立春
清晨 正午 夜空 午夜 星光 弦月 月影 星辰 北极星 天琴座
远方 回声 光年 时光 彩光 光影 流萤 霞云 云帆 晴岚

大海 浪花 潮汐 海湾 海岛 沙滩 贝壳 珊瑚 珍珠 海浪
小溪 清泉 瀑布 河流 江水 湖泊 池塘 水滴 水波 涟漪
河岸 山谷 峡湾 山峰 峡谷 丘陵 高原 沙丘 雪山 冰川
山丘 岩石 矿石 玛瑙 翡翠 琥珀 水晶 宝石 钻石 碧玉
蓝宝石 石英 白玉 绿松石 云母 金砂 青金石 欧泊 月长石 黄玉
北岸 南山 西岭 东海 海峡 港湾 礁石 岛屿 湖畔 江南
溪流 山泉 温泉 冰湖 绿野 海角 旷野 沙漠 高山 林间
岛礁 悬崖 石林 山岭 冰山 平原 潭水 山坡 沼泽 田园
远山 长河 地平线 绿地 草甸 竹海 泉眼 波涛 沙洲 山川
水乡 雨林 深海 岸边 洞穴 寒潭 松涛 沙砾 鹅卵石 山麓

风筝 纸船 飞艇 火箭 飞机 热气球 帆船 小舟 竹筏 汽笛
单车 滑板 风车 灯塔 罗盘 指南针 望远镜 地图 背包 行囊
钢琴 吉他 提琴 长笛 竖琴 鼓点 木琴 琵琶 竹笛 口琴
音符 旋律 乐章 节拍 和弦 歌声 童谣 铃声 乐谱 琴弦
画笔 颜料 蜡笔 水彩 素描 墨水 书签 信封 邮票 纸鹤
积木 拼图 魔方 风帆 秋千 陀螺 气球 泡泡 弹珠 棋子
灯笼 烛光 烟花 雨伞 沙漏 时钟 秒针 闹钟 台灯 折扇
木桥 小路 廊桥 城堡 小屋 庭院 窗台 书房 屋檐 广场
围巾 手套 斗篷 草帽 丝带 纽扣 琉璃 彩带 风衣 口袋
橙色 海蓝 夕照 墨绿 靛蓝 金黄 绯红 雪白 蔚蓝 彩虹糖
`
	.trim()
	.split(/\s+/);

const en = `
Squirrel Lark Otter Puffin Panda Beluga Egret Starfish Fawn Dolphin
Fox Penguin Lynx Gull Toucan Seal Whale Zebra Raccoon Sloth
Capybara Beaver Gazelle Magpie Butterfly Swan Hawk Frog Peacock Rabbit
Deer Hedgehog Dove Finch Bobcat Firefly Heron Owl Dragonfly Kingfisher
Mustang Ferret Cheetah Bear Buffalo Wolf Lion Canary Goldfish Rhino
Moose Kestrel Chinchilla Kangaroo Hippo Elephant Jellyfish Crane Turtle Goose
Falcon Parrot Jay Thrush Wren Seahorse Koi Pheasant Robin Eagle
Swift Cardinal Bison Unicorn Bee Kitten Ibis Tern Koala Flamingo
Petrel Elk Pelican Badger Newt Mantis Hare Bluebird Pony Walrus
Cicada Gecko Wombat Cricket Tiger Mouse Osprey Trout Quail Sparrow

Apple Pear Mango Peach Cherry Lemon Lime Pomelo Orange Persimmon
Melon Lychee Blueberry Plum Papaya Guava Date Nectarine Chestnut Coconut
Pineapple Berry Grape Kiwi Mulberry Kumquat Hazelnut Cashew Walnut Apricot
Almond Fig Raisin Raspberry Carambola Loquat Avocado Currant Pistachio Olive
Peanut Tangerine Cranberry Durian Pepper Prune Basil Lentil Bean Vanilla
Potato Corn Pumpkin Squash Lotus Mushroom Okra Onion Radish Ginger
Barley Rice Sorghum Oat Rye Wheat Millet Taro Sesame Soybean
Chai Matcha Cocoa Coffee Latte Juice Soda Mocha Honey Tea
Pudding Tart Cookie Waffle Bread Fudge Gelato Jelly Pancake Sugar
Mochi Muffin Pretzel Bagel Biscuit Dumpling Bun Donut Scone Crumpet

Pine Ginkgo Cypress Banyan Birch Maple Willow Cedar Cotton Bamboo
Laurel Sycamore Spruce Oak Poplar Acorn Ivy Fern Wisteria Reed
Blossom Orchid Lily Jasmine Rose Daisy Daffodil Iris Poppy Dahlia
Azalea Peony Tulip Violet Lavender Bluebell Magnolia Buttercup Pansy Clover
Bloom Petal Hibiscus Crocus Primrose Aster Heather Lilac Sunflower Cosmos
Gardenia Freesia Hyacinth Zinnia Mimosa Yarrow Verbena Pimento Marigold Lupine
Moss Dandelion Sage Parsley Mint Rosemary Thyme Dill Fennel Plantain
Flax Sorrel Chive Vine Sorbet Palm Juniper Elm Redwood Aspen
Bud Sprout Leaf Wreath Seed Twig Branch Canopy Bark Sapling
Garden Oasis Meadow Forest Prairie Field Orchard Grove Thicket Aloe

Galaxy Moonlight Nebula Aurora Comet Meteor Crescent Zodiac Starlight Luna
Venus Polaris Jupiter Mercury Mars Saturn Uranus Neptune Earth Pluto
Sunrise Sunset Dawn Daybreak Sunny Dusk Twilight Evening Daylight Gleam
Cloud Sky Azure Mist Nimbus Horizon Rainbow Cumulus Cirrus Heaven
Breeze Rain Dew Snow Zephyr Glimmer Drizzle Snowflake Frost Raindrop
Flurry Shower Haze Blizzard Fog Sunshine Ray Lightning Thunder Dewdrop
Glow Halo Storm Tundra Chime Ember Equinox Summer Autumn Spring
Winter July June April May Solstice Glacier August January March
Morning Noon Midnight Orion Star Eclipse Moonbeam Vega Sirius Lyra
Echo Beam Orbit Nova Prism Shadow Spark Solar Lunar Zenith

Ocean Wave Tide Bay Island Beach Shell Coral Pearl Surf
Creek Water Cascade River Lake Pond Drop Brook Ripple Stream
Bank Valley Fjord Peak Canyon Hill Plateau Dune Summit Cliff
Ridge Rock Ore Agate Jade Amber Crystal Gem Diamond Beryl
Sapphire Quartz Marble Granite Mica Ruby Topaz Opal Moonstone Garnet
Shore Bluff Coast Strait Cove Harbor Reef Lagoon Atoll Delta
Rapids Geyser Mangrove Iceberg Glade Cape Wildwood Desert Mountain Ravine
Inlet Crow Boulder Alpine Icefield Plain Pool Slope Marsh Pasture
Foothill Waterfall Vista Park Grassland Jungle Fountain Current Sandbar Range
Wetland Woodland Deepsea Pebble Cave Basin Sand Gravel Flint Stone

Kite Skiff Blimp Rocket Jet Balloon Sailboat Canoe Raft Whistle
Bicycle Skate Windmill Beacon Compass Anchor Telescope Map Backpack Satchel
Piano Guitar Violin Flute Harp Drum Xylophone Lute Clarinet Cello
Note Melody Sonata Rhythm Chord Song Carol Bell Opera String
Brush Palette Crayon Ink Sketch Quill Bookmark Letter Stamp Origami
Block Puzzle Cube Sail Swing Spinner Domino Bubble Token Chess
Lantern Candle Sparkler Umbrella Hourglass Clock Watch Timer Lamp Fan
Bridge Path Arch Castle Cabin Patio Window Library Roof Plaza
Scarf Mitten Helmet Hat Ribbon Button Glass Lace Jacket Pocket
Indigo Teal Scarlet Emerald Cobalt Gold Crimson Silver Blue Copper
`
	.trim()
	.split(/\s+/);

function randomIndex(size) {
	// Discard the incomplete bucket so every outcome is equally likely.
	const limit = Math.floor(2 ** 32 / size) * size;
	const value = new Uint32Array(1);
	do {
		crypto.getRandomValues(value);
	} while (value[0] >= limit);
	return value[0] % size;
}

export function randomNickname(language = getCurrentLanguage()) {
	const words = language === 'zh' ? zh : en;
	const word = words.at(randomIndex(words.length));
	return word + String(randomIndex(10000)).padStart(4, '0');
}

export function ensureNickname(input) {
	if (!input.value.trim()) setNickname(input, randomNickname(), true);
	return input.value.trim();
}

// Do not infer a random name from its spelling. A typed "Lark1234" is manual.
const generatedNames = new WeakMap();

export function setNickname(input, value, generated) {
	input.value = value;
	if (!generated) {
		generatedNames.delete(input);
		return;
	}
	if (!generatedNames.has(input)) {
		input.addEventListener('input', () => generatedNames.delete(input), { once: true });
	}
	generatedNames.set(input, value);
}

export function isRandomNickname(input) {
	return generatedNames.get(input) === input.value;
}

const prefixKey = (name) =>
	name
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[-_.]*[0-9]+$/, '');
const pools = new Map([...zh.map((word) => [word, zh]), ...en.map((word) => [word, en])]);

// Resolve from immutable, authenticated introductions, never from prior display
// labels. Identical peer sets must agree regardless of language or handshake order.
export function roomNicknames(members) {
	const result = new Map();
	const taken = new Set();
	const generated = [];
	for (const { id, name, rank } of members) {
		if (typeof name !== 'string' || name.length > 32) continue;
		const word = name.slice(0, -4);
		const words = pools.get(word);
		if (words && Number.isSafeInteger(rank) && rank >= 0 && /\d{4}$/.test(name)) {
			generated.push({ id, name, rank, words });
		} else {
			taken.add(prefixKey(name));
		}
	}
	// Prefer smaller initial rosters, then use the same binary ID ordering as
	// the peer handshake. Reserve everyone's first choices before using alternates.
	generated.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const conflicts = [];
	for (const member of generated) {
		const key = prefixKey(member.name);
		if (taken.has(key)) conflicts.push(member);
		else taken.add(key);
	}
	for (const { id, name, words } of conflicts) {
		const suffix = name.slice(-4);
		// Spread simultaneous identical proposals across the pool, even when
		// their numeric suffixes also match. Peer IDs are ephemeral hex strings.
		const start = (Number(suffix) + (Number.parseInt(id.slice(0, 8), 16) || 0)) % words.length;
		for (let i = 0; ; i++) {
			const word = words.at((start + i) % words.length);
			// A chat can outgrow the single-word pool. Continue with word pairs.
			let prefix = word;
			for (
				let group = Math.floor(i / words.length);
				group > 0;
				group = Math.floor((group - 1) / words.length)
			) {
				prefix = words.at((group - 1) % words.length) + prefix;
			}
			if (taken.has(prefixKey(prefix))) continue;
			taken.add(prefixKey(prefix));
			result.set(id, prefix + suffix);
			break;
		}
	}
	return result;
}
