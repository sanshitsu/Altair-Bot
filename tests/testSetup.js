process.env.BOT_LANG = 'id';

const { config } = await import('../src/config.js');

config.llmApiKeys = [];
config.llmApiKey = '';
config.fallbackProviders = [];
config.sessionPersist = false;
config.requestQueueWaitMs = 0;
config.antigravityEnabled = false;
config.imageSearchProvider = 'brave';
config.imageSearchApiKey = '';
config.taskChannelId = '300000000000000005';
config.d2dReminderChannelId = '300000000000000003';
config.dailyReminderChannelId = '300000000000000001';
