<template>
    <div class="print">
        <p>{{ title }}</p>
    </div>
</template>

<script setup>
import { ref } from 'vue'
import { getReportDate } from './utils/api'

const title = ref('report')
const loading = ref(true)
const isNotData = ref(false)

const getReport = () =>{
    getReportDate().then(res =>{
        console.log(res)
    }).catch( err =>{
        console.log(err)
    })
}

const convertBs = (unit, value) => {
    const multiplier = unit == 1 ? 18 : 1;
    const result = ((value ?? 0) * multiplier).toFixed(unit == 1 ? 0 : 1);
    const finalResult = unit == 1 ? Number(result) : result;
    return finalResult
}
</script>
