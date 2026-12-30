import { createVaporApp } from 'vue';
import App from './App.vue';
import './style.css';

// Vapor mode skips the virtual DOM entirely; every component uses `<script setup vapor>`.
createVaporApp(App).mount('#app');
