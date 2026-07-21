<template>
    <div class="tir-agp">
        <h4>{{ item.tir.common != 0 ? parseInt(item.tir.normal).toFixed(0) : 0 }}</h4>
    </div>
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
