(() => {
  const box = document.createElement("div")
  box.style.width = "100px"
  box.style.width = "200px"
  box.style.width = "300px"
  box.style.height = "48px"
  box.style.backgroundColor = "blue"
  document.body.appendChild(box)
  if (box.offsetWidth !== 300) throw new Error("initial width")
  box.addEventListener("click", () => {
    box.style.width = "200px"
    if (box.offsetWidth !== 200) throw new Error("click width")
  })
})()
