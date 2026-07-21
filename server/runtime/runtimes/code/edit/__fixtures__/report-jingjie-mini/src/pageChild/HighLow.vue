<template>
    <div class="high-low"></div>
</template>

<script setup>
import { watch } from 'vue'

const getPageSum = () =>{
    return 1
}

watch(() =>{
    getPageSum();
})

watch( () => {
    getPageSum();
})
</script>
