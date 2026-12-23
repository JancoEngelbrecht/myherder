const r=new Set(["sold","dead"]);function u(t){return(t||[]).filter(e=>!r.has(e.status)).reduce((e,n)=>e+Number(n.count),0)}export{u as l};
