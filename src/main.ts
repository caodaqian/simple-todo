import { createApp } from 'vue';
import './main.css';
import App from './App.vue';
import { registerDailyStickySchedule } from './services/dailyStickyScheduleService';

registerDailyStickySchedule();
createApp(App).mount('#app');
