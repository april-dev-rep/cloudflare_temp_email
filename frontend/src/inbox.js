import { createApp } from 'vue';
import ReadInbox from './views/ReadInbox.vue';

// 查件页独立启动，不挂载账号路由、全局登录状态或第三方脚本。
createApp(ReadInbox).mount('#inbox');
