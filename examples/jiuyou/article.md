---
project: 酒友-蒲松龄
language: zh-CN
duration_target_sec: 180
voice: Chinese (Mandarin)_Radio_Host
image_style: gongbi
image_provider: minimax
tts_provider: minimax
require_visual_approval: true
visual_mode: image
setting: 明清之际，中国乡村
historical_images: 'off'
video_sources: 'off'
story:
  art: 绢本淡彩工笔，细线勾勒，冷青夜色与暖黄烛光。单幅横构图，不画文字。
  roles:
    che:
      voice: Chinese (Mandarin)_Sincere_Adult
      look: 车生，黑布巾，短须，笑眼，灰蓝旧布袍，袖肘补丁
      changes:
        scene_22: 车生，同一黑布巾、短须和笑眼，深青团云纹绸袍，净白袖口，无补丁
    fox:
      look: 赤褐狐狸，胸腹浅白，尾尖雪白
    guest:
      voice: Chinese (Mandarin)_Gentle_Youth
      look: 狐客，年轻无须，黑儒巾，赭红袍白领，笑眼，人的相貌，无耳尾
---

# 《酒友》｜蒲松龄

## 1. 床头的酒

冬至，夜长。今夜，给你讲一篇蒲松龄的《酒友》。

有个读书人，姓车。家里不宽裕，偏偏好喝酒。每晚临睡，非得满满地喝上三大杯，才睡得着。床头那只酒樽，就没空过。

## 2. 半夜醒来

有天夜里，车生睡醒了，一翻身，怎么身边还躺着一个人？

他想，大概是盖在身上的衣裳滑下来了。伸手一摸，毛茸茸的。像只猫，可比猫大得多。

他举起蜡烛一照。好一只狐狸！蜷着身子，醉得正香。

再拿起酒瓶一瞧，空了。

车生笑了。“这可是我的酒友啊！”

他舍不得惊醒它，拿衣裳给它盖好，又把自己的胳膊给它枕着。蜡烛也没吹，倒要看看它醒来会怎么样。

## 3. 睡得可好

过了一阵，狐狸打了个呵欠，伸伸懒腰。车生笑着问，“睡得可好啊？”

掀开衣裳一看，竟是个戴着儒巾的俊俏书生。那书生赶忙下床行礼，谢他不杀之恩。

车生一把拉他上来。“我爱喝酒，旁人都说我痴。只有你懂我！往后常来，别见外。”

书生答应了。等车生一觉醒来，身边已经空了。

## 4. 又到黄昏

车生特地备了一大壶好酒，专等着他。

傍晚，人果然来了。两人膝挨着膝，喝了起来。这位客人酒量好，说话又风趣。两个人都嫌，怎么认识得这么晚！

客人说，“老喝你的好酒，拿什么报答你呢？”

“喝几杯酒，也值得挂在嘴上？”

“可你手头紧，买酒的钱来得不容易。往后这酒钱，我得替你想想办法。”

## 5. 酒钱

第二天晚上，客人告诉车生，往东南走七里，路边有人遗落了银子。

天刚亮，车生就去了。果然捡到二两银子，转头便买了好菜，留着晚上下酒。

客人又指点他，从院子后头挖出十多万枚铜钱。车生乐了。“这下可不用愁买酒了！”

客人却说，“车辙里那点积水，能舀上几回呢？”

## 6. 四十多石荞麦

过了些日子，市上荞麦便宜。客人让他趁低价买进来。车生一口气收了四十多石，人人都笑他。

没多久，天大旱，庄稼都枯了，只有荞麦还来得及种。车生把荞麦当种子卖，赚了十倍，渐渐置下了二百亩好田。

往后，种麦还是种黍，早种还是晚种，他都要问问这位酒友。

## 7. 一家人

日子久了，客人管车生的妻子叫嫂子，待车生的孩子，就跟待自己的孩子一样。

后来，车生去世了。

那只狐狸，就再也没来过。

## 8. 冬至

冬至夜长。愿你也有个朋友，天一擦黑，就知道他会来。

## Scenes

```yaml
scenes:
- id: scene_1
  duration: 5
  component: ImageBackground
  caption: 雪窗
  visual: 暮雪村巷，茅屋窗格透出一盏暖光
  on_screen: []
  speakers: []
  narration: 冬至，夜长。今夜，给你讲一篇蒲松龄的《酒友》。
  lead_in_sec: 0.4
- id: scene_2
  duration: 11
  component: ImageBackground
  caption: 三杯
  visual: 床边独饮，白瓷酒樽与烛台在右
  on_screen:
  - che
  speakers: []
  narration: 有个读书人，姓车。家里不宽裕，偏偏好喝酒。每晚临睡，非得满满地喝上三大杯，才睡得着。床头那只酒樽，就没空过。
- id: scene_3
  duration: 6
  component: ImageBackground
  caption: 夜醒
  visual: 夜醒低头，被褥隆起，下面全遮住
  on_screen:
  - che
  speakers: []
  narration: 有天夜里，车生睡醒了，一翻身，怎么身边还躺着一个人？
- id: scene_4
  duration: 8
  component: ImageBackground
  caption: 指尖
  visual: 手指摸到被角一小撮毛，特写不见全貌
  on_screen: []
  speakers: []
  narration: 他想，大概是盖在身上的衣裳滑下来了。伸手一摸，毛茸茸的。像只猫，可比猫大得多。
- id: scene_5
  duration: 5
  component: ImageBackground
  caption: 举烛
  visual: 举烛照见蜷睡的狐狸
  on_screen:
  - che
  - fox
  speakers: []
  narration: 他举起蜡烛一照。好一只狐狸！蜷着身子，醉得正香。
- id: scene_6
  duration: 6
  component: ImageBackground
  caption: 空瓶
  visual: 笑着将空酒樽倒过来
  on_screen:
  - che
  speakers:
  - che
  narration: 再拿起酒瓶一瞧，空了。车生笑了。“这可是我的酒友啊！”
- id: scene_7
  duration: 10
  component: ImageBackground
  caption: 掖衣
  visual: 替醉狐掖衣，手臂垫在它头下
  on_screen:
  - che
  - fox
  speakers: []
  narration: 他舍不得惊醒它，拿衣裳给它盖好，又把自己的胳膊给它枕着。蜡烛也没吹，倒要看看它醒来会怎么样。
- id: scene_8
  duration: 6
  component: ImageBackground
  caption: 懒腰
  visual: 狐狸打呵欠伸腰
  on_screen:
  - fox
  speakers:
  - che
  narration: 过了一阵，狐狸打了个呵欠，伸伸懒腰。车生笑着问，“睡得可好啊？”
- id: scene_9
  duration: 8
  component: ImageBackground
  caption: 下拜
  visual: 床边书生从右向左俯身作揖
  on_screen:
  - che
  - guest
  speakers: []
  narration: 掀开衣裳一看，竟是个戴着儒巾的俊俏书生。那书生赶忙下床行礼，谢他不杀之恩。
- id: scene_10
  duration: 8
  component: ImageBackground
  caption: 挽袖
  visual: 床沿车生伸手挽住来客衣袖
  on_screen:
  - che
  - guest
  speakers:
  - che
  narration: 车生一把拉他上来。“我爱喝酒，旁人都说我痴。只有你懂我！往后常来，别见外。”
- id: scene_11
  duration: 5
  component: ImageBackground
  caption: 空枕
  visual: 车生望向空枕，晨光入窗
  on_screen:
  - che
  speakers: []
  narration: 书生答应了。等车生一觉醒来，身边已经空了。
- id: scene_12
  duration: 4
  component: ImageBackground
  caption: 备酒
  visual: 黄昏檐下，车生正往大酒壶里添酒
  on_screen:
  - che
  speakers: []
  narration: 车生特地备了一大壶好酒，专等着他。
- id: scene_13
  duration: 10
  component: ImageBackground
  caption: 促膝
  visual: 矮桌双杯，两人促膝大笑
  on_screen:
  - che
  - guest
  speakers: []
  narration: 傍晚，人果然来了。两人膝挨着膝，喝了起来。这位客人酒量好，说话又风趣。两个人都嫌，怎么认识得这么晚！
- id: scene_14
  duration: 7
  component: ImageBackground
  caption: 敬酒
  visual: 狐客从右递杯，车生笑着摆手
  on_screen:
  - che
  - guest
  speakers:
  - guest
  - che
  narration: 客人说，“老喝你的好酒，拿什么报答你呢？”“喝几杯酒，也值得挂在嘴上？”
- id: scene_15
  duration: 7
  component: ImageBackground
  caption: 补丁
  visual: 狐客低头看车生的袖肘补丁
  on_screen:
  - che
  - guest
  speakers:
  - guest
  narration: “可你手头紧，买酒的钱来得不容易。往后这酒钱，我得替你想想办法。”
- id: scene_16
  duration: 7
  component: ImageBackground
  caption: 指路
  visual: 狐客指向窗外月下山路
  on_screen:
  - che
  - guest
  speakers: []
  narration: 第二天晚上，客人告诉车生，往东南走七里，路边有人遗落了银子。
- id: scene_17
  duration: 7
  component: ImageBackground
  caption: 拾银
  visual: 清晨车生在路边拾起银子
  on_screen:
  - che
  speakers: []
  narration: 天刚亮，车生就去了。果然捡到二两银子，转头便买了好菜，留着晚上下酒。
- id: scene_18
  duration: 8
  component: ImageBackground
  caption: 窖藏
  visual: 后院车生蹲在新挖出的铜钱罐前
  on_screen:
  - che
  speakers:
  - che
  narration: 客人又指点他，从院子后头挖出十多万枚铜钱。车生乐了。“这下可不用愁买酒了！”
- id: scene_19
  duration: 5
  component: ImageBackground
  caption: 车辙
  visual: 泥土车辙中的积水倒映枝条，空镜
  on_screen: []
  speakers:
  - guest
  narration: 客人却说，“车辙里那点积水，能舀上几回呢？”
- id: scene_20
  duration: 9
  component: ImageBackground
  caption: 囤荞
  visual: 集市车生买进成袋的荞麦，路人窃笑
  on_screen:
  - che
  - guest
  speakers: []
  narration: 过了些日子，市上荞麦便宜。客人让他趁低价买进来。车生一口气收了四十多石，人人都笑他。
- id: scene_21
  duration: 10
  component: ImageBackground
  caption: 售种
  visual: 特写车生的旧衣袖和手，把荞麦种子倒入农夫手中，远处旱田
  on_screen: []
  speakers: []
  narration: 没多久，天大旱，庄稼都枯了，只有荞麦还来得及种。车生把荞麦当种子卖，赚了十倍，渐渐置下了二百亩好田。
- id: scene_22
  duration: 6
  component: ImageBackground
  caption: 问田
  visual: 树下两人远望连片良田
  on_screen:
  - che
  - guest
  speakers: []
  narration: 往后，种麦还是种黍，早种还是晚种，他都要问问这位酒友。
- id: scene_23
  duration: 8
  component: ImageBackground
  caption: 嫂侄
  visual: 烛下车生夫妇微笑，狐客拿纸风车逗孩子
  on_screen:
  - che
  - guest
  speakers: []
  narration: 日子久了，客人管车生的妻子叫嫂子，待车生的孩子，就跟待自己的孩子一样。
- id: scene_24
  duration: 15
  component: ImageBackground
  caption: 空席
  visual: 黄昏空席，桌上两只白瓷杯，一支烛，门外暮色，无人
  on_screen: []
  speakers: []
  narration: 后来，车生去世了。那只狐狸，就再也没来过。冬至夜长。愿你也有个朋友，天一擦黑，就知道他会来。
  pauses:
    - {after: "后来，车生去世了。", seconds: 0.4}
    - {after: "那只狐狸，就再也没来过。", seconds: 4.2}
    - {after: "冬至夜长。", seconds: 0.4}
  hold_after_sec: 0.55
```
